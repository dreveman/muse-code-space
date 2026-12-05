import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { copyTextToClipboard } from "./clipboard";
import { DialogShell } from "./Dialogs";
import { ExpandButton } from "./MoreCompanionsButton";
import { hasProviderIcon, ProviderIcon } from "./ProviderIcons";
import { modelProviders, providerSetupPrompt, type ModelProvider } from "./providerSetup";

const FEATURED_PROVIDERS = modelProviders.filter((item) => hasProviderIcon(item.id));
const MORE_PROVIDERS = modelProviders.filter((item) => !hasProviderIcon(item.id));
const WELCOME_PROVIDER_ICONS = [
  { id: "openai", name: "OpenAI" },
  { id: "anthropic", name: "Anthropic" },
  { id: "google", name: "Google" },
  { id: "meta", name: "Meta" },
] as const;

export function ProviderSetupActions({ provider, modelId, showManualCopy = false, onCopyFailure }: {
  provider: ModelProvider;
  modelId?: string;
  showManualCopy?: boolean;
  onCopyFailure?: (trigger: HTMLButtonElement) => void;
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(showManualCopy ? "failed" : "idle");
  const manualCopyRef = useRef<HTMLTextAreaElement>(null);
  const prompt = providerSetupPrompt(provider, modelId);
  useEffect(() => {
    if (copyState === "failed") manualCopyRef.current?.focus();
  }, [copyState]);
  const copyPrompt = async (trigger: HTMLButtonElement) => {
    if (await copyTextToClipboard(prompt)) {
      setCopyState("copied");
      if (document.activeElement === document.body) trigger.focus();
    } else if (onCopyFailure) onCopyFailure(trigger);
    else setCopyState("failed");
  };
  return (
    <div className="provider-setup">
      <div className="provider-setup-actions">
        <a className="provider-setup-control" href={provider.accountUrl} target="_blank" rel="noopener noreferrer"
          aria-label={`Open API account page for ${provider.name} (new tab)`}>
          {hasProviderIcon(provider.id) && <ProviderIcon providerId={provider.id} size={15} />}
          <span>Open API account page</span>
        </a>
        <button className="provider-setup-control" type="button" onClick={(event) => void copyPrompt(event.currentTarget)}
          aria-label={`Copy setup prompt for ${provider.name}`}>{copyState === "copied" ? "Copied" : "Copy setup prompt"}</button>
        <span className="companion-sr-only" role="status">{copyState === "copied" ? "Setup prompt copied. Paste it into your Muse assistant chat." : ""}</span>
      </div>
      {copyState === "failed" && (
        <label className="provider-setup-manual">
          <span>Clipboard unavailable. Copy this prompt manually:</span>
          <textarea ref={manualCopyRef} aria-label="Setup prompt" rows={5} readOnly value={prompt}
            onFocus={(event) => event.currentTarget.select()} />
        </label>
      )}
      {provider.kind === "decision" && (
        <p className="provider-setup-note">Decision &amp; image models power codemode classify and image calls — they don’t add chat companions.</p>
      )}
      {provider.kind === "both" && (
        <p className="provider-setup-note">Also enables this provider’s decision &amp; image models for codemode classify and image calls.</p>
      )}
    </div>
  );
}

export function ModelProviderSetupDialog({ initialProvider, modelId, showManualCopy = false, onClose }: {
  initialProvider?: ModelProvider;
  modelId?: string;
  showManualCopy?: boolean;
  onClose: () => void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const moreId = useId();
  const [providerId, setProviderId] = useState<string>(initialProvider?.id ?? "");
  const [manualCopy, setManualCopy] = useState(showManualCopy);
  const [showMore, setShowMore] = useState<boolean>(() => Boolean(initialProvider && !hasProviderIcon(initialProvider.id)));
  const provider = modelProviders.find(({ id }) => id === providerId);
  const selectProvider = (id: string) => {
    setManualCopy(false);
    setProviderId(id);
  };
  return createPortal(
    <DialogShell labelledBy={titleId} describedBy={descriptionId} busy={false} onCancel={onClose}>
      <h2 id={titleId}>Model providers</h2>
      <p id={descriptionId}>Open a provider’s API account page, then paste its setup prompt into your Muse assistant chat. Connect credentials in Secure Vault, never in chat.</p>
      <div className="provider-setup-field">
        <span>Provider</span>
        <div className="provider-picker-list" role="group" aria-label="Featured providers">
          {FEATURED_PROVIDERS.map((item, index) => {
            const selected = item.id === providerId;
            return (
              <button
                key={item.id}
                type="button"
                className={`provider-picker-option is-featured${selected ? " is-selected" : ""}`}
                aria-pressed={selected}
                data-autofocus={(!manualCopy && index === 0) || undefined}
                onClick={() => selectProvider(item.id)}
              >
                <ProviderIcon providerId={item.id} size={17} />
                <span>{item.name}</span>
              </button>
            );
          })}
        </div>
        {MORE_PROVIDERS.length > 0 && (
          <div className="provider-picker-more">
            <ExpandButton
              expanded={showMore}
              controls={moreId}
              className="provider-picker-more-button"
              onToggle={() => setShowMore((value) => !value)}
            >
              {showMore ? "Fewer providers" : `More providers (${MORE_PROVIDERS.length})`}
            </ExpandButton>
            {showMore && (
              <div id={moreId} className="provider-picker-more-grid" role="group" aria-label="More providers">
                {MORE_PROVIDERS.map((item) => {
                  const selected = item.id === providerId;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={`provider-picker-option${selected ? " is-selected" : ""}`}
                      aria-pressed={selected}
                      onClick={() => selectProvider(item.id)}
                    >
                      <span>{item.name}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
      {provider && <ProviderSetupActions key={provider.id} provider={provider} modelId={modelId}
        showManualCopy={manualCopy} />}
      <div className="confirm-dialog-actions">
        <button className="confirm-dialog-cancel" type="button" onClick={onClose}>Done</button>
      </div>
    </DialogShell>,
    document.body,
  );
}

export function WelcomeModelProviderCard({
  onDismiss,
}: {
  onDismiss?: () => void;
}) {
  const [dialogState, setDialogState] = useState<{ trigger: HTMLButtonElement | null } | null>(null);

  return (
    <div className="welcome-callout welcome-provider-callout">
      {onDismiss && (
        <button
          type="button"
          className="welcome-callout-dismiss"
          aria-label="Dismiss model providers card"
          title="Dismiss model providers card"
          onClick={onDismiss}
        >
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
            <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
          </svg>
        </button>
      )}
      <div className="welcome-callout-body">
        <h3>Connect a model provider</h3>
        <p>Connect your API account to start coding with companions.</p>
        <div className="welcome-callout-actions welcome-provider-actions">
          <button
            type="button"
            className="welcome-btn-primary"
            aria-haspopup="dialog"
            onClick={(event) => setDialogState({ trigger: event.currentTarget })}
          >
            Connect new provider
          </button>
          <span className="welcome-provider-icons" aria-hidden="true">
            {WELCOME_PROVIDER_ICONS.map((provider) => (
              <span key={provider.id} className="welcome-provider-icon-mark" title={provider.name}>
                <ProviderIcon providerId={provider.id} size={18} />
              </span>
            ))}
          </span>
        </div>
      </div>
      {dialogState && (
        <ModelProviderSetupDialog
          onClose={() => {
            const trigger = dialogState.trigger;
            setDialogState(null);
            trigger?.focus();
          }}
        />
      )}
    </div>
  );
}
