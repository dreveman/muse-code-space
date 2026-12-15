import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { copyTextToClipboard } from "./clipboard";

const REDIRECT_URI = "https://github.com/dreveman/muse-code-space";
const STATUS_KEY = ["google-status"];

function GoogleSetupDialog({ onClose, onConnected }: { onClose: () => void; onConnected: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [setup, setSetup] = useState<{ authUrl: string; state: string } | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { dialog.current?.showModal(); }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (setup) {
        const result = await api.completeGoogleSetup({ state: setup.state, code: code.trim() });
        if (!result.ok) { setError(result.error ?? "Could not connect Google."); return; }
        setCode("");
        onConnected();
        return;
      }
      const result = await api.startGoogleSetup({ client_id: clientId.trim(), client_secret: clientSecret.trim() });
      if (!result.ok || !result.auth_url || !result.state) { setError(result.error ?? "Could not start Google setup."); return; }
      setClientSecret("");
      setSetup({ authUrl: result.auth_url, state: result.state });
    } catch {
      setError("Could not complete the request. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog ref={dialog} className="repo-menu repo-setup-menu spotify-setup-menu" aria-labelledby={titleId}
      style={{ position: "fixed", inset: 0, maxHeight: "calc(100% - 32px)", overflowY: "auto" }}
      onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}>
      <div className="repo-setup-header"><strong id={titleId}>Google setup</strong></div>
      <form className="repo-setup-form" onSubmit={(event) => void submit(event)}>
        {setup ? (
          <>
            <p className="repo-manage-description">
              <a href={setup.authUrl} target="_blank" rel="noopener noreferrer" className="spotify-setup-link">Authorize in Google ↗</a>
              {" and approve all three permissions. Copy the final URL from your browser, then return here."}
            </p>
            <label className="repo-setup-field">
              <span>Completion URL or code</span>
              <input type="text" value={code} onChange={(event) => setCode(event.target.value)} disabled={busy}
                autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={8192} />
            </label>
          </>
        ) : (
          <>
            <p className="repo-manage-description">
              Enable Drive, Docs and Slides in <a href="https://console.cloud.google.com/" target="_blank" rel="noopener noreferrer" className="spotify-setup-link">Google Cloud</a>,
              publish the consent screen, and create a Web application OAuth client with this redirect URI:
            </p>
            <div className="repo-manage-field">
              <code className="repo-manage-field-value spotify-redirect-uri">{REDIRECT_URI}</code>
              <button type="button" className="repo-manage-copy" aria-label="Copy redirect URI" onClick={() => void copyTextToClipboard(REDIRECT_URI).then(setCopied)}>
                {copied ? "✓" : "Copy"}
              </button>
            </div>
            <label className="repo-setup-field">
              <span>Client ID</span>
              <input type="text" value={clientId} onChange={(event) => setClientId(event.target.value)} disabled={busy}
                autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={200} />
            </label>
            <label className="repo-setup-field">
              <span>Client Secret</span>
              <input type="password" value={clientSecret} onChange={(event) => setClientSecret(event.target.value)} disabled={busy}
                autoComplete="off" maxLength={512} />
            </label>
          </>
        )}
        {error && <p className="repo-setup-error" role="alert">{error}</p>}
        <div className="spotify-setup-actions">
          {setup && <button type="button" className="repo-setup-action" disabled={busy}
            onClick={() => { setSetup(null); setCode(""); setError(null); }}>Start over</button>}
          <button type="button" className="repo-setup-action" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="repo-setup-action repo-setup-submit"
            disabled={busy || (setup ? !code.trim() : !clientId.trim() || !clientSecret.trim())}>
            {busy ? "Connecting…" : setup ? "Complete setup" : "Connect"}
          </button>
        </div>
      </form>
    </dialog>
  );
}

export function WelcomeGoogleCard() {
  const queryClient = useQueryClient();
  const status = useQuery({ queryKey: STATUS_KEY, queryFn: () => api.getGoogleStatus({}), staleTime: 30_000, retry: false });
  const reconnect = status.data?.reconnect_needed === true;
  const connected = status.data?.connected === true;
  const [setupOpen, setSetupOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function disconnect() {
    setBusy(true);
    setError(null);
    try {
      const result = await api.disconnectGoogle({});
      if (!result.ok) { setError(result.error ?? "Could not disconnect Google."); return; }
      await queryClient.invalidateQueries({ queryKey: STATUS_KEY });
    } catch {
      setError("Could not disconnect Google. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="welcome-callout welcome-spotify-callout">
      <div className="welcome-callout-body">
        <h3>Google Drive, Docs &amp; Slides</h3>
        <p>Let companions find, read and create Google files.</p>
        <div className="welcome-callout-actions welcome-spotify-actions">
          {connected && <span className="welcome-spotify-connected-pill">Connected to Google</span>}
          {!connected && <button type="button" className="companion-music-connect welcome-spotify-connect-btn"
            aria-haspopup="dialog" disabled={busy || status.isPending} onClick={() => { setError(null); setSetupOpen(true); }}>
            {reconnect ? "Reconnect Google" : "Connect Google"}
          </button>}
          {(connected || reconnect) && <button type="button" className="welcome-spotify-disconnect-btn" disabled={busy}
            aria-label="Disconnect Google" title="Disconnect Google" onClick={() => void disconnect()}>
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="m5 5 14 14m0-14L5 19" />
            </svg>
          </button>}
        </div>
        {error && <span className="companion-music-error" role="alert">{error}</span>}
      </div>
      {setupOpen && <GoogleSetupDialog onClose={() => setSetupOpen(false)} onConnected={() => {
        setSetupOpen(false);
        void queryClient.invalidateQueries({ queryKey: STATUS_KEY });
      }} />}
    </div>
  );
}
