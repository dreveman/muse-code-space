import { useState } from "react";
import type { CompanionModelAccess } from "../../server/src/companionModels";
import { ModelProviderSetupDialog, ProviderSetupActions } from "./ModelProviderSetup";
import { providerForModel } from "./providerSetup";

export function CompanionLock() {
  return <svg className="companion-lock" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
    <rect x="3.5" y="7" width="9" height="7" rx="2" />
    <path d="M5.5 7V4.5a2.5 2.5 0 0 1 5 0V7" />
  </svg>;
}

export function CompanionAccessNotice({ access, modelId, modelName, compact = false }: {
  access: CompanionModelAccess;
  modelId: string;
  modelName: string;
  compact?: boolean;
}) {
  const [setup, setSetup] = useState<{ trigger: HTMLButtonElement; manualCopy: boolean } | null>(null);
  if (access.status === "ready") return null;
  const provider = providerForModel(modelId);
  return <div className="companion-access-notice">
    <span role="status" title={modelName}><CompanionLock /> {compact ? "Model unavailable" : "This model is unavailable. Configure its provider or pick another model."}</span>
    {provider ? (
      <ProviderSetupActions key={modelId} provider={provider} modelId={modelId}
        onCopyFailure={(trigger) => setSetup({ trigger, manualCopy: true })} />
    ) : (
      <button className="provider-setup-control" type="button" aria-haspopup="dialog"
        onClick={(event) => setSetup({ trigger: event.currentTarget, manualCopy: false })}>Choose a provider</button>
    )}
    {setup && <ModelProviderSetupDialog initialProvider={provider} modelId={modelId} showManualCopy={setup.manualCopy} onClose={() => {
      setSetup(null);
      setup.trigger.focus();
    }} />}
  </div>;
}
