import { useEffect, useRef, useState, type ReactNode } from "react";
import { companionModelAccess } from "../../server/src/companionModels";
import { displayAgentName } from "./agentColor";
import { agentVisualStatus } from "./agentStatus";
import { api, type ApiResponse } from "./api";
import { companions, type Companion } from "./Companions";
import type { CatalogModel } from "./modelLabel";
import { WelcomeModelProviderCard } from "./ModelProviderSetup";
import { ExpandButton } from "./MoreCompanionsButton";
import { connectedProvidersFromModels } from "./providerSetup";
import { PreviewTabIcon } from "./PreviewPanel";
import { sessionTaskTitle } from "./sessionList";
import { SmartLogIcon } from "./SmartLogPanel";
import { WelcomeSpotifyCard } from "./SpotifyMusic";
import { WelcomeGoogleCard } from "./GoogleDrive";
import {
  autoDismissProvidersCardOnce,
  DISMISSED_ITEMS_EVENT,
  hasAutoDismissedProvidersCard,
  isUiItemDismissed,
  resolveStarterExamplesForAvailableCompanions,
  setUiItemDismissed,
  type StarterExampleDefinition,
  type StarterExampleId,
} from "./starterExamples";

type Session = ApiResponse<typeof api, "listSessions">["sessions"][number];

export function timeOfDayGreeting(userName?: string | null, hour = new Date().getHours()): string {
  const base =
    hour < 5
      ? "GOOD EVENING"
      : hour < 12
        ? "GOOD MORNING"
        : hour < 17
          ? "GOOD AFTERNOON"
          : "GOOD EVENING";
  const trimmed = userName?.trim();
  return trimmed ? `${base}, ${trimmed}` : base;
}

function WelcomeStatusDot({ session }: { session: Session }) {
  const visual = agentVisualStatus(session);
  if (visual === "working") {
    return <span className="working-spinner welcome-session-spinner" aria-label="Working" />;
  }
  if (visual === "complete") {
    return (
      <span className="welcome-session-check" aria-label="Completed">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m3.5 8.5 3 3 6-6.5" />
        </svg>
      </span>
    );
  }
  return <span className={`welcome-session-dot status-${visual}`} aria-hidden="true" />;
}

function WelcomeStarterIllustration({
  id,
  assistantName,
}: {
  id: StarterExampleId;
  assistantName: string;
}) {
  if (id === "game") {
    return (
      <div className="welcome-illus-window welcome-starter-illus-window" aria-hidden="true">
        <div className="welcome-illus-tabbar">
          <span className="welcome-illus-tab">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <rect x="1.75" y="4.25" width="12.5" height="7.5" rx="3.75" />
              <path d="M5.25 6.75v2.5M4 8h2.5" />
              <circle cx="10.25" cy="7.25" r="0.7" fill="currentColor" stroke="none" />
              <circle cx="11.75" cy="8.75" r="0.7" fill="currentColor" stroke="none" />
            </svg>
            Muse Jump
          </span>
          <span className="welcome-starter-score">HI 02840 · 01420</span>
        </div>
        <div className="welcome-starter-game-stage">
          <svg className="welcome-starter-game-svg" viewBox="0 0 260 76" fill="none">
            {/* Clouds / stars */}
            <circle cx="42" cy="16" r="1.5" fill="currentColor" opacity="0.28" />
            <circle cx="128" cy="12" r="1.5" fill="currentColor" opacity="0.22" />
            <circle cx="212" cy="18" r="1.5" fill="currentColor" opacity="0.28" />
            <path d="M78 20h18M170 15h14" stroke="currentColor" strokeOpacity="0.18" strokeWidth="2" strokeLinecap="round" />
            {/* Jump arc */}
            <path d="M52 54 Q 82 14 112 54" stroke="#1d74f5" strokeOpacity="0.28" strokeWidth="1.5" strokeDasharray="3 3" />
            {/* Jumping hero */}
            <g transform="translate(68, 16)">
              <rect x="0" y="4" width="20" height="18" rx="6" fill="#1d74f5" />
              <circle cx="14" cy="10" r="2" fill="#fff" />
              <path d="M4 22l-2 5M16 22l3 4" stroke="#1d74f5" strokeWidth="2.2" strokeLinecap="round" />
            </g>
            {/* Obstacles on the track */}
            <rect x="148" y="42" width="10" height="20" rx="3" fill="currentColor" opacity="0.55" />
            <rect x="162" y="47" width="8" height="15" rx="2.5" fill="currentColor" opacity="0.4" />
            <rect x="222" y="44" width="10" height="18" rx="3" fill="currentColor" opacity="0.5" />
            {/* Ground line */}
            <line x1="12" y1="62" x2="248" y2="62" stroke="currentColor" strokeOpacity="0.24" strokeWidth="2" strokeLinecap="round" />
          </svg>
        </div>
      </div>
    );
  }
  if (id === "trip-overview") {
    return (
      <div className="welcome-illus-window welcome-starter-illus-window" aria-hidden="true">
        <div className="welcome-illus-tabbar">
          <span className="welcome-illus-tab">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M14.25 2.5 7.2 9.55" />
              <path d="m14.25 2.5-4.4 11.75-2.65-4.7-4.7-2.65L14.25 2.5Z" />
            </svg>
            <span>Tokyo Trip</span>
          </span>
          <span className="welcome-illus-live">
            <i /> @{assistantName}
          </span>
        </div>
        <div className="welcome-illus-body welcome-starter-list-body">
          <div className="welcome-starter-item-row">
            <span className="welcome-starter-badge">FLIGHT</span>
            <span className="welcome-starter-item-main">SFO → HND · NH 7</span>
            <span className="welcome-starter-item-status ok">✓ Confirmed</span>
          </div>
          <div className="welcome-starter-item-row">
            <span className="welcome-starter-badge">HOTEL</span>
            <span className="welcome-starter-item-main">Shibuya Hotel · 5n</span>
            <span className="welcome-starter-item-status ok">✓ Confirmed</span>
          </div>
          <div className="welcome-starter-item-row">
            <span className="welcome-starter-badge">TRAIN</span>
            <span className="welcome-starter-item-main">Narita Express · 15:40</span>
            <span className="welcome-starter-item-status dim">Seat 8A</span>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="welcome-illus-window welcome-starter-illus-window" aria-hidden="true">
      <div className="welcome-illus-tabbar">
        <span className="welcome-illus-tab">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3.25 5.25h9.5l-.75 8.25h-8l-.75-8.25Z" />
            <path d="M5.75 5.25V4a2.25 2.25 0 0 1 4.5 0v1.25" />
          </svg>
          <span>Shopping List</span>
        </span>
        <span className="welcome-illus-live">
          <i /> @{assistantName}
        </span>
      </div>
      <div className="welcome-illus-body welcome-starter-list-body">
        <div className="welcome-starter-item-row">
          <span className="welcome-starter-badge">BUY</span>
          <span className="welcome-starter-item-main">Espresso beans</span>
          <span className="welcome-starter-item-status dim">@{assistantName}</span>
        </div>
        <div className="welcome-starter-item-row">
          <span className="welcome-starter-badge live">SHIP</span>
          <span className="welcome-starter-item-main">Running shoes</span>
          <span className="welcome-starter-item-status ok">● Thu</span>
        </div>
        <div className="welcome-starter-item-row">
          <span className="welcome-starter-badge">BUY</span>
          <span className="welcome-starter-item-main">Oat milk · 2 cartons</span>
          <span className="welcome-starter-item-status dim">Weekly</span>
        </div>
      </div>
    </div>
  );
}

function TerminalIllustration() {
  return (
    <div className="welcome-illus-window" aria-hidden="true">
      <div className="welcome-illus-tabbar">
        <span className="welcome-illus-tab">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
            <path d="M7.5 9.5l3 2.5-3 2.5M12.5 15h4" />
          </svg>
          Terminal
        </span>
        <span className="welcome-illus-close">×</span>
      </div>
      <div className="welcome-illus-subbar">
        <span className="welcome-illus-live">
          <i /> Connected
        </span>
      </div>
      <div className="welcome-illus-body">
        <div className="welcome-illus-dim">~/workspace/app</div>
        <div className="welcome-illus-cmd">&gt; bun test</div>
        <div className="welcome-illus-ok">✓ 24 tests passed</div>
        <div className="welcome-illus-prompt">
          &gt; <span className="welcome-illus-cursor" />
        </div>
      </div>
    </div>
  );
}

function PreviewIllustration() {
  return (
    <div className="welcome-illus-window" aria-hidden="true">
      <div className="welcome-illus-tabbar">
        <span className="welcome-illus-tab">
          <PreviewTabIcon />
          Preview
        </span>
        <span className="welcome-illus-close">×</span>
      </div>
      <div className="welcome-illus-subbar">
        <span className="welcome-illus-url">127.0.0.1:5173</span>
        <span className="welcome-illus-live">
          <i />
        </span>
      </div>
      <div className="welcome-illus-body welcome-illus-preview-body">
        <div className="welcome-illus-badge">● Live</div>
        <div className="welcome-illus-preview-title">My Website</div>
        <div className="welcome-illus-dim">Updates automatically as you make changes.</div>
      </div>
    </div>
  );
}

function SmartLogIllustration() {
  return (
    <div className="welcome-illus-window" aria-hidden="true">
      <div className="welcome-illus-tabbar">
        <span className="welcome-illus-tab">
          <SmartLogIcon />
          Smart Log
        </span>
        <span className="welcome-illus-close">×</span>
      </div>
      <div className="welcome-illus-body welcome-illus-sl-body">
        <div className="welcome-illus-sl-pill">You are here</div>
        <div className="welcome-illus-sl-row">
          <span className="welcome-illus-sl-dot head" />
          <span className="welcome-illus-sl-text">Add live preview tab</span>
          <span className="welcome-illus-sl-tag">main</span>
        </div>
        <div className="welcome-illus-sl-row">
          <span className="welcome-illus-sl-dot" />
          <span className="welcome-illus-sl-text welcome-illus-dim">Initial repository setup</span>
        </div>
      </div>
    </div>
  );
}

function GitHubIllustration() {
  return (
    <div className="welcome-illus-window" aria-hidden="true">
      <div className="welcome-illus-tabbar">
        <span className="welcome-illus-tab">
          <svg viewBox="0 0 16 16" fill="currentColor">
            <path d="M8 0C3.58 0 0 3.58 0 8a8 8 0 0 0 5.47 7.59c.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.5 7.5 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
          </svg>
          acme/web-app
        </span>
        <span className="welcome-illus-live">
          <i /> Monitoring
        </span>
      </div>
      <div className="welcome-illus-body">
        <div className="welcome-illus-gh-pr">
          <span className="welcome-illus-gh-badge">PR #42</span>
          <span className="welcome-illus-sl-text">Add live preview tab</span>
        </div>
        <div className="welcome-illus-ok">✓ 4 CI checks passed</div>
        <div className="welcome-illus-dim">Watching for review comments</div>
      </div>
    </div>
  );
}

function MentionIllustration({ assistantName = "Jolly" }: { assistantName?: string } = {}) {
  return (
    <div className="welcome-illus-window" aria-hidden="true">
      <div className="welcome-illus-tabbar">
        <span className="welcome-illus-tab">@ Mention</span>
      </div>
      <div className="welcome-illus-body">
        <div className="welcome-illus-mention-row active">
          <span className="welcome-illus-mention-chip">@Remy</span>
          <span className="welcome-illus-dim">Companion</span>
        </div>
        <div className="welcome-illus-mention-row">
          <span className="welcome-illus-mention-chip muse">@{assistantName}</span>
          <span className="welcome-illus-dim">Your Muse assistant</span>
        </div>
        <div className="welcome-illus-cmd">
          Ask <span className="welcome-illus-mention-inline">@Remy</span> to check the tests
        </div>
      </div>
    </div>
  );
}

function SplitViewIllustration() {
  return (
    <div className="welcome-illus-window" aria-hidden="true">
      <div className="welcome-illus-tabbar">
        <span className="welcome-illus-tab">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <rect x="2" y="2.5" width="12" height="11" rx="2" />
            <path d="M8 2.5v11" />
          </svg>
          Split view
        </span>
        <span className="welcome-illus-live">
          <i /> Linked
        </span>
      </div>
      <div className="welcome-illus-split-body">
        <div className="welcome-illus-split-pane">
          <div className="welcome-illus-split-head">
            <span className="welcome-illus-sl-dot head" />
            <span>Poppy</span>
          </div>
          <div className="welcome-illus-dim">Build UI layout</div>
          <div className="welcome-illus-ok">✓ Ready</div>
        </div>
        <div className="welcome-illus-split-pane">
          <div className="welcome-illus-split-head">
            <span className="welcome-illus-sl-dot head" />
            <span>Remy</span>
          </div>
          <div className="welcome-illus-dim">Run test suite</div>
          <div className="welcome-illus-ok">● Working</div>
        </div>
      </div>
    </div>
  );
}

const FEATURES = [
  {
    id: "mention",
    title: "Message companions with @.",
    description: "Type @ in any conversation to message another companion or your Muse assistant.",
    Illustration: MentionIllustration,
  },
  {
    id: "split",
    title: "Link tasks in split view.",
    description: "Use Split view in the menu to link two active conversations side by side.",
    Illustration: SplitViewIllustration,
  },
  {
    id: "github",
    title: "Work on your GitHub repos.",
    description: "Clone repos, open pull requests, and watch CI checks and reviews.",
    Illustration: GitHubIllustration,
  },
  {
    id: "terminal",
    title: "A terminal in your workspace.",
    description: "Run a command, inspect logs, or check a test without leaving the conversation.",
    Illustration: TerminalIllustration,
  },
  {
    id: "preview",
    title: "Preview your website live.",
    description: "See the webpage you’re building and watch it update as your companion makes changes.",
    Illustration: PreviewIllustration,
  },
  {
    id: "smartlog",
    title: "Your git stack, in view.",
    description: "Inspect uncommitted changes, commit history, and pull request checks in Smart Log.",
    Illustration: SmartLogIllustration,
  },
] as const;

export function HomeWelcomeCard({
  sessions,
  availableCompanions = companions,
  models,
  userName = null,
  assistantName = null,
  formatTime,
  onSelectSession,
  onPickCompanion,
  onStartExample,
}: {
  sessions: readonly Session[];
  availableCompanions?: readonly Companion[];
  models?: readonly CatalogModel[];
  userName?: string | null;
  assistantName?: string | null;
  formatTime: (iso: string) => string;
  onSelectSession: (id: string) => void;
  onPickCompanion: () => void;
  onStartExample?: (companionId: string, example: StarterExampleDefinition) => void;
}) {
  const [featureIndex, setFeatureIndex] = useState(0);
  const [hovered, setHovered] = useState(false);
  const [starterIndex, setStarterIndex] = useState(0);
  const [starterHovered, setStarterHovered] = useState(false);
  const [examplesDismissed, setExamplesDismissed] = useState<boolean>(() => isUiItemDismissed("examples"));
  const [companionsDismissed, setCompanionsDismissed] = useState<boolean>(() => isUiItemDismissed("companions"));
  const [spotifyDismissed, setSpotifyDismissed] = useState<boolean>(() => isUiItemDismissed("spotify"));
  const [tipsDismissed, setTipsDismissed] = useState<boolean>(() => isUiItemDismissed("tips"));
  const [providersDismissed, setProvidersDismissed] = useState<boolean>(() => isUiItemDismissed("providers"));
  const [moreOpen, setMoreOpen] = useState(false);
  const connectedProviders = connectedProvidersFromModels(models);
  const pendingProvidersAutoDismiss =
    !providersDismissed &&
    connectedProviders !== undefined &&
    connectedProviders.length > 0 &&
    !hasAutoDismissedProvidersCard();

  useEffect(() => {
    if (!pendingProvidersAutoDismiss) return;
    if (autoDismissProvidersCardOnce()) {
      setProvidersDismissed(true);
    }
  }, [pendingProvidersAutoDismiss]);
  const stageRef = useRef<HTMLDivElement>(null);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>(() => ({
    width: typeof window !== "undefined" ? window.innerWidth : 900,
    height: typeof window !== "undefined" ? window.innerHeight : 700,
  }));
  const [animCompanionIdx, setAnimCompanionIdx] = useState(1);

  useEffect(() => {
    const syncDismissed = () => {
      setExamplesDismissed(isUiItemDismissed("examples"));
      setCompanionsDismissed(isUiItemDismissed("companions"));
      setSpotifyDismissed(isUiItemDismissed("spotify"));
      setTipsDismissed(isUiItemDismissed("tips"));
      setProvidersDismissed(isUiItemDismissed("providers"));
    };
    window.addEventListener(DISMISSED_ITEMS_EVENT, syncDismissed);
    return () => window.removeEventListener(DISMISSED_ITEMS_EVENT, syncDismissed);
  }, []);

  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({ width: Math.round(rect.width), height: Math.round(rect.height) });
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const recentSessions = sessions.filter((session) => !session.archived).slice(0, 5);
  const feature = FEATURES[featureIndex] ?? FEATURES[0];
  const Illustration = feature.Illustration;
  const resolvedAssistantName = assistantName?.trim() || "Jolly";
  const readyCompanions = availableCompanions.filter(
    (companion) => companionModelAccess(companion, models).status === "ready",
  );
  const starterExamples = resolveStarterExamplesForAvailableCompanions(
    readyCompanions,
    resolvedAssistantName,
  );
  const activeStarter = starterExamples[starterIndex % Math.max(1, starterExamples.length)] ?? starterExamples[0];
  const showStarterShowcase = !examplesDismissed && Boolean(activeStarter);
  const showCompanionCallout = !showStarterShowcase && !companionsDismissed && readyCompanions.length > 0;

  const dismissStarterExamples = () => {
    setExamplesDismissed(true);
    setUiItemDismissed("examples", true);
  };
  const dismissCompanionCallout = () => {
    setCompanionsDismissed(true);
    setUiItemDismissed("companions", true);
  };
  const dismissSpotifyCallout = () => {
    setSpotifyDismissed(true);
    setUiItemDismissed("spotify", true);
  };
  const dismissTipsCallout = () => {
    setTipsDismissed(true);
    setUiItemDismissed("tips", true);
  };
  const dismissProvidersCallout = () => {
    setProvidersDismissed(true);
    setUiItemDismissed("providers", true);
  };
  const teamMembers = ["nova", "poppy", "tilly", "remy", "sage"]
    .map((id) => companions.find((c) => c.id === id))
    .filter((c): c is (typeof companions)[number] => Boolean(c));

  // Animate only one companion at a time, stepping in a non-adjacent order so
  // they never blink in unison.
  useEffect(() => {
    if (typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      return;
    }
    const order = [1, 3, 0, 4, 2];
    let step = 0;
    const timer = window.setInterval(() => {
      step = (step + 1) % order.length;
      setAnimCompanionIdx(order[step]!);
    }, 4800);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <div ref={stageRef} className="welcome-home-stage">
      <section
        className="welcome-home-card"
        aria-label="Welcome to Code Space"
      >
        <span className="companion-sr-only">Select a task to see its conversation.</span>
        <header className="welcome-home-header">
          <span className="welcome-home-eyebrow">{timeOfDayGreeting(userName)}</span>
          <h2 className="welcome-home-headline">
            {recentSessions.length > 0 ? "Pick up where you left off." : "Start a new conversation."}
          </h2>
        </header>

        {(() => {
          const starterCardNode =
            showStarterShowcase && activeStarter ? (
              <div
                key="starter"
                className="welcome-callout welcome-starter-callout"
                aria-label="Starter project examples"
                onPointerEnter={() => setStarterHovered(true)}
                onPointerLeave={() => setStarterHovered(false)}
              >
                <button
                  type="button"
                  className="welcome-callout-dismiss"
                  aria-label="Dismiss starter examples"
                  title="Dismiss starter examples"
                  onClick={dismissStarterExamples}
                >
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                    <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
                  </svg>
                </button>
                <div className="welcome-callout-body">
                  <h3>{activeStarter.cardHeadline}</h3>
                  <p>{activeStarter.cardDescription}</p>
                  <div className="welcome-starter-art">
                    <WelcomeStarterIllustration
                      id={activeStarter.example.id}
                      assistantName={resolvedAssistantName}
                    />
                  </div>
                  <div className="welcome-callout-actions">
                    <button
                      type="button"
                      className="welcome-btn-primary welcome-starter-cta"
                      onClick={() => onStartExample?.(activeStarter.companion.id, activeStarter.example)}
                    >
                      <img
                        className="welcome-starter-cta-avatar"
                        src={activeStarter.companion.artwork.still}
                        alt=""
                        aria-hidden="true"
                      />
                      <span>{activeStarter.label}</span>
                    </button>
                  </div>
                </div>
                <div className="welcome-feature-dots welcome-starter-dots" role="tablist" aria-label="Starter examples">
                  {starterExamples.map((item, idx) => {
                    const active = idx === starterIndex % starterExamples.length;
                    return (
                      <button
                        key={item.example.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        aria-label={item.label}
                        className={`welcome-feature-dot${active ? " active" : ""}${starterHovered ? " paused" : ""}`}
                        onClick={() => setStarterIndex(idx)}
                      >
                        <span className="welcome-feature-dot-track">
                          {active && (
                            <span
                              key={starterIndex}
                              className="welcome-feature-dot-fill"
                              onAnimationEnd={() => {
                                setStarterIndex((current) => (current + 1) % starterExamples.length);
                              }}
                            />
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null;

          const companionCardNode = showCompanionCallout ? (
            <div key="companions" className="welcome-callout">
              <button
                type="button"
                className="welcome-callout-dismiss"
                aria-label="Dismiss companion card"
                title="Dismiss companion card"
                onClick={dismissCompanionCallout}
              >
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                  <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
                </svg>
              </button>
              <div className="welcome-callout-body">
                <h3>Work with specialized code companions</h3>
                <p>Pick a companion tuned for your task.</p>
                <div className="welcome-team-photo style-medallions" aria-label="The coding companions">
                  {teamMembers.map((companion, idx) => {
                    const animateThis = idx === animCompanionIdx;
                    return (
                      <div
                        key={companion.id}
                        className={`welcome-team-member member-${companion.id}`}
                        title={`${companion.name} — ${companion.role}`}
                        onPointerEnter={() => setAnimCompanionIdx(idx)}
                      >
                        <img
                          className="welcome-team-img-still"
                          src={companion.artwork.still}
                          alt={companion.name}
                        />
                        {animateThis && (
                          <img
                            className="welcome-team-img-anim"
                            src={companion.artwork.portraitIdle}
                            alt=""
                            aria-hidden="true"
                            loading="lazy"
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
                <div className="welcome-callout-actions">
                  <button type="button" className="welcome-btn-primary" onClick={onPickCompanion}>
                    Pick a companion
                  </button>
                </div>
              </div>
            </div>
          ) : null;

          const spotifyCardNode = !spotifyDismissed ? (
            <WelcomeSpotifyCard key="spotify" onDismiss={dismissSpotifyCallout} />
          ) : null;

          const showProviderCallout = !providersDismissed && !pendingProvidersAutoDismiss;
          const providerCardNode = showProviderCallout ? (
            <WelcomeModelProviderCard key="providers" onDismiss={dismissProvidersCallout} />
          ) : null;

          const tipsCardNode = !tipsDismissed ? (
            <div
              key="tips"
              className="welcome-callout welcome-starter-callout welcome-tips-callout"
              aria-label="Explore Code Space features"
              onPointerEnter={() => setHovered(true)}
              onPointerLeave={() => setHovered(false)}
            >
              <button
                type="button"
                className="welcome-callout-dismiss"
                aria-label="Dismiss tips"
                title="Dismiss tips"
                onClick={dismissTipsCallout}
              >
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
                  <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
                </svg>
              </button>
              <div className="welcome-callout-body">
                <h3>{feature.title}</h3>
                <p>{feature.description}</p>
                <div className="welcome-starter-art welcome-tips-art">
                  {feature.id === "mention" ? (
                    <MentionIllustration assistantName={resolvedAssistantName} />
                  ) : (
                    <Illustration />
                  )}
                </div>
              </div>
              <div className="welcome-feature-dots welcome-starter-dots" role="tablist" aria-label="Feature slides">
                {FEATURES.map((item, idx) => {
                  const active = idx === featureIndex;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      aria-label={item.title}
                      className={`welcome-feature-dot${active ? " active" : ""}${hovered ? " paused" : ""}`}
                      onClick={() => setFeatureIndex(idx)}
                    >
                      <span className="welcome-feature-dot-track">
                        {active && (
                          <span
                            key={featureIndex}
                            className="welcome-feature-dot-fill"
                            onAnimationEnd={() => {
                              setFeatureIndex((current) => (current + 1) % FEATURES.length);
                            }}
                          />
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null;

          type CardEntry = { id: string; height: number; preferredPane: "left" | "right"; node: ReactNode };
          const entries: CardEntry[] = [];
          if (providerCardNode) {
            entries.push({ id: "providers", height: 112, preferredPane: "left", node: providerCardNode });
          }
          if (starterCardNode) entries.push({ id: "starter", height: 308, preferredPane: "left", node: starterCardNode });
          if (companionCardNode) entries.push({ id: "companions", height: 186, preferredPane: "left", node: companionCardNode });
          // Spotify has higher priority than Tips and stacks under the Example card on desktop
          if (spotifyCardNode) entries.push({ id: "spotify", height: 112, preferredPane: "left", node: spotifyCardNode });
          entries.push({ id: "google", height: 112, preferredPane: "left", node: <WelcomeGoogleCard key="google" /> });
          if (tipsCardNode) entries.push({ id: "tips", height: 280, preferredPane: "right", node: tipsCardNode });

          const canUseTwoPanes = stageSize.width >= 596 && entries.length >= 2;
          const recentHeight = recentSessions.length > 0 ? recentSessions.length * 38 + 10 : 0;
          // Budget below the header that fits inside the stage without scrolling
          const columnBudget = Math.max(240, stageSize.height - (canUseTwoPanes ? 148 : 186));

          const leftVisible: ReactNode[] = [];
          const rightVisible: ReactNode[] = [];
          const overflowCards: ReactNode[] = [];

          if (canUseTwoPanes) {
            let leftUsed = recentHeight;
            let rightUsed = 0;
            for (const entry of entries) {
              const gapLeft = leftUsed > 0 ? 10 : 0;
              const gapRight = rightUsed > 0 ? 10 : 0;
              if (entry.preferredPane === "right") {
                if (rightUsed === 0 || rightUsed + gapRight + entry.height <= columnBudget) {
                  rightVisible.push(entry.node);
                  rightUsed += gapRight + entry.height;
                } else if (leftUsed + gapLeft + entry.height <= columnBudget) {
                  leftVisible.push(entry.node);
                  leftUsed += gapLeft + entry.height;
                } else {
                  overflowCards.push(entry.node);
                }
              } else {
                if ((leftUsed === 0 && recentSessions.length === 0) || leftUsed + gapLeft + entry.height <= columnBudget) {
                  leftVisible.push(entry.node);
                  leftUsed += gapLeft + entry.height;
                } else if (rightUsed === 0 || rightUsed + gapRight + entry.height <= columnBudget) {
                  rightVisible.push(entry.node);
                  rightUsed += gapRight + entry.height;
                } else {
                  overflowCards.push(entry.node);
                }
              }
            }
          } else {
            let used = recentHeight;
            for (const entry of entries) {
              const gap = used > 0 ? 10 : 0;
              if (leftVisible.length === 0 && recentSessions.length === 0) {
                leftVisible.push(entry.node);
                used += gap + entry.height;
              } else if (used + gap + entry.height <= columnBudget) {
                leftVisible.push(entry.node);
                used += gap + entry.height;
              } else {
                overflowCards.push(entry.node);
              }
            }
          }

          const hasSecondPane = rightVisible.length > 0;

          return (
            <>
              <div className={`welcome-home-columns${hasSecondPane ? " has-two-panes" : ""}`}>
                <div className="welcome-home-main">
                  {recentSessions.length > 0 && (
                    <div className="welcome-session-list" role="list" aria-label="Recent conversations">
                      {recentSessions.map((session) => {
                        const companionName = displayAgentName(session.title);
                        const taskSummary =
                          session.session_summary?.trim() ||
                          session.summary?.trim() ||
                          sessionTaskTitle(session) ||
                          "Conversation";
                        const unread = agentVisualStatus(session) === "unread";
                        const relTime = formatTime(session.updated_at);
                        return (
                          <button
                            key={session.id}
                            type="button"
                            className={`welcome-session-row${unread ? " is-unread" : ""}`}
                            onClick={() => onSelectSession(session.id)}
                          >
                            <WelcomeStatusDot session={session} />
                            <span className="welcome-session-text">
                              <span className="welcome-session-companion">{companionName}</span>
                              <span className="welcome-session-sep" aria-hidden="true">›</span>
                              <span className="welcome-session-summary">{taskSummary}</span>
                            </span>
                            <span className="welcome-session-meta">{relTime}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {leftVisible}
                </div>
                {hasSecondPane && (
                  <aside className="welcome-home-feature" aria-label="Explore Code Space features">
                    {rightVisible}
                  </aside>
                )}
              </div>

              {overflowCards.length > 0 && (
                <section className="companion-details welcome-more-section">
                  <ExpandButton
                    expanded={moreOpen}
                    controls="welcome-more-cards"
                    className="companion-more-button"
                    onToggle={() => setMoreOpen((v) => !v)}
                  >
                    {moreOpen ? "Show less" : "More"}
                  </ExpandButton>
                  {moreOpen && (
                    <div
                      id="welcome-more-cards"
                      className={`welcome-more-grid${canUseTwoPanes && overflowCards.length > 1 ? " has-two-panes" : ""}`}
                    >
                      {overflowCards}
                    </div>
                  )}
                </section>
              )}
            </>
          );
        })()}
      </section>
    </div>
  );
}
