import type { CompanionModelAccess } from "../../server/src/companionModels";

export function CompanionLock() {
  return <svg className="companion-lock" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
    <rect x="3.5" y="7" width="9" height="7" rx="2" />
    <path d="M5.5 7V4.5a2.5 2.5 0 0 1 5 0V7" />
  </svg>;
}

export function CompanionAccessNotice({ access, modelName, compact = false }: { access: CompanionModelAccess; modelName: string; compact?: boolean }) {
  if (access.status === "ready") return null;
  return <div className="companion-access-notice" role="status">
    <span title={modelName}><CompanionLock /> {compact ? "Unavailable in Pi" : "This model is unavailable. Configure its provider in Pi or pick another model."}</span>
  </div>;
}
