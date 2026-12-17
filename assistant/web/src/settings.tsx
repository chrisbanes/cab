import {
  type FormEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import {
  type AssistantCheckInSettings,
  type AssistantCredential,
  type AssistantCredentialIssued,
  type CheckIns,
  credentialDeliverySchema,
  type OutsideApp,
  outsideAppSchema,
  type Session,
} from "../../server/contracts.js";
import { ClientError } from "./api.js";
import type { AssistantClient } from "./assistant-api.js";
import { Button, ResourceStatus, StatusBadge } from "./components.js";
import { Notifications } from "./notifications.js";
import { useResource } from "./resource.js";
import {
  alertsUnavailableMessage,
  checkInSummary,
  credentialApps,
  credentialAppsRefusal,
  credentialDates,
  credentialDeliveryRefusal,
  credentialInterruptions,
  credentialStateLabels,
  deliveryLabels,
  parseTimes,
  scopeLabels,
  settingsRefusal,
  type WeekendMode,
  weekendMode,
} from "./settings-presentation.js";
import { onIos } from "./platform.js";
import { sourceAppLabels } from "./decision-presentation.js";

const outsideApps = outsideAppSchema.options;
const credentialDeliveryOptions = credentialDeliverySchema.options;
import { Alert } from "./ui/alert.js";

/** Whether this browser can take alerts: the same check Notifications makes. */
const pushSupported = () =>
  window.isSecureContext &&
  "serviceWorker" in navigator &&
  "PushManager" in window &&
  "Notification" in window;

/** The page was opened from the Home Screen rather than in a browser tab. */
const standalone = () =>
  window.matchMedia("(display-mode: standalone)").matches ||
  (navigator as Navigator & { standalone?: boolean }).standalone === true;

/** The error code of a failed request; a sign-in that ended is handled by the app. */
const codeOf = (error: unknown) =>
  error instanceof ClientError ? error.code : "unavailable";

/**
 * Settings: check-in times, alerts on this browser, and the credentials agents outside cab
 * connect with. Check-ins are written to config.json, as `cab-assistant init` writes them.
 */
export function Settings({
  client,
  session,
}: {
  client: AssistantClient;
  session: Session;
}) {
  return (
    <div className="settings">
      <p className="introduction muted">
        Edits here apply at once; config.json and the CLI see the same values.
      </p>
      <CheckInSettings client={client} session={session} />
      <section className="settings-section" aria-labelledby="alerts-heading">
        <h2 id="alerts-heading">Notifications</h2>
        <p className="body muted">
          Alerts for time-sensitive decisions on this browser.
        </p>
        {pushSupported() ? (
          <Notifications client={client} session={session} />
        ) : (
          <p className="body" role="status">
            {alertsUnavailableMessage({
              secureContext: window.isSecureContext,
              ios: onIos(),
              standalone: standalone(),
            })}
          </p>
        )}
      </section>
      <ConnectedAgents client={client} session={session} />
    </div>
  );
}

function CheckInSettings({
  client,
  session,
}: {
  client: AssistantClient;
  session: Session;
}) {
  const loader = useCallback(
    (signal: AbortSignal) => client.readCheckIns(signal),
    [client],
  );
  const { state, refresh } = useResource(
    `${session.csrfToken}:check-ins`,
    loader,
  );
  return (
    <section className="settings-section" aria-labelledby="check-ins-heading">
      <h2 id="check-ins-heading">Check-ins</h2>
      <p className="body muted">
        When you look at cab. A decision that can't wait until the next check-in
        alerts you.
      </p>
      {state.data && state.error && (
        // A failed refresh keeps the last data: say so, and offer another read.
        <ResourceStatus
          state={state}
          retry={() => void refresh()}
          label="Check-ins"
        />
      )}
      {state.data ? (
        <CheckInForm
          // A saved change starts the form again from what was saved.
          key={JSON.stringify(state.data)}
          settings={state.data}
          client={client}
          session={session}
          onSaved={refresh}
        />
      ) : state.error === "config-invalid" ? (
        <Alert variant="destructive" role="alert">
          <p className="body">
            {settingsRefusal("check-ins", "config-invalid")}
          </p>
        </Alert>
      ) : (
        <ResourceStatus
          state={state}
          retry={() => void refresh()}
          label="Check-ins"
        />
      )}
    </section>
  );
}

function CheckInForm({
  settings,
  client,
  session,
  onSaved,
}: {
  settings: AssistantCheckInSettings;
  client: AssistantClient;
  session: Session;
  onSaved: () => Promise<void>;
}) {
  const saved = settings.checkIns;
  const [weekdays, setWeekdays] = useState(saved?.weekdays.join(", ") ?? "");
  const [mode, setMode] = useState<WeekendMode>(weekendMode(saved));
  const [weekends, setWeekends] = useState(saved?.weekends?.join(", ") ?? "");
  const [timeZone, setTimeZone] = useState(saved?.timeZone ?? "");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const hint = useId();

  const save = async (checkIns: CheckIns | null) => {
    setBusy(true);
    setNotice(null);
    try {
      await client.setCheckIns({ checkIns }, session.csrfToken);
      // Held disabled until the saved values are read back, so no edit is lost to it.
      await onSaved();
    } catch (error) {
      const code = codeOf(error);
      // The inputs stay as typed, to correct and save again.
      if (code !== "unauthenticated")
        setNotice(settingsRefusal("check-ins", code));
    } finally {
      setBusy(false);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void save({
      weekdays: parseTimes(weekdays),
      ...(mode === "none"
        ? { weekends: [] }
        : mode === "custom"
          ? { weekends: parseTimes(weekends) }
          : {}),
      ...(timeZone.trim() ? { timeZone: timeZone.trim() } : {}),
    });
  };
  return (
    <form className="settings-form" onSubmit={submit}>
      <p className="body" role="status">
        {checkInSummary(saved, settings.systemTimeZone)}
      </p>
      <fieldset className="settings-fields" disabled={busy}>
        <label className="field body" htmlFor="check-ins-weekdays">
          Weekday times
          <input
            id="check-ins-weekdays"
            data-slot="input"
            value={weekdays}
            placeholder="09:00, 13:00, 17:30"
            aria-describedby={hint}
            onChange={(event) => setWeekdays(event.target.value)}
            required
          />
        </label>
        <p id={hint} className="metadata muted">
          24-hour HH:MM, separated by commas.
        </p>
        <label className="field body" htmlFor="check-ins-weekend-mode">
          Weekends
          <select
            id="check-ins-weekend-mode"
            data-slot="native-select"
            value={mode}
            onChange={(event) => setMode(event.target.value as WeekendMode)}
          >
            <option value="same">Same as weekdays</option>
            <option value="none">No check-ins</option>
            <option value="custom">Their own times</option>
          </select>
        </label>
        {mode === "custom" && (
          <label className="field body" htmlFor="check-ins-weekends">
            Weekend times
            <input
              id="check-ins-weekends"
              data-slot="input"
              value={weekends}
              placeholder="10:00"
              aria-describedby={hint}
              onChange={(event) => setWeekends(event.target.value)}
              required
            />
          </label>
        )}
        <label className="field body" htmlFor="check-ins-time-zone">
          Time zone
          <input
            id="check-ins-time-zone"
            data-slot="input"
            value={timeZone}
            placeholder={`${settings.systemTimeZone} (system)`}
            onChange={(event) => setTimeZone(event.target.value)}
          />
        </label>
      </fieldset>
      {notice && (
        <Alert variant="destructive" role="alert">
          <p className="body">{notice}</p>
        </Alert>
      )}
      <div className="decision-actions">
        <Button type="submit" disabled={busy}>
          Save check-ins
        </Button>
        {saved && (
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={() => void save(null)}
          >
            Clear check-ins
          </Button>
        )}
      </div>
    </form>
  );
}

/**
 * The bearer credentials agents outside cab connect with: listed without their tokens, issued
 * with the token shown once, and revoked for good after a confirmation.
 */
function ConnectedAgents({
  client,
  session,
}: {
  client: AssistantClient;
  session: Session;
}) {
  const loader = useCallback(
    (signal: AbortSignal) => client.readCredentials(signal),
    [client],
  );
  const { state, refresh } = useResource(
    `${session.csrfToken}:credentials`,
    loader,
  );
  const [issued, setIssued] = useState<AssistantCredentialIssued | null>(null);
  const [revoking, setRevoking] = useState<AssistantCredential | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const confirm = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (revoking) confirm.current?.showModal();
  }, [revoking]);

  const revoke = async (credential: AssistantCredential) => {
    setBusy(true);
    setNotice(null);
    try {
      await client.revokeCredential(credential.id, session.csrfToken);
    } catch (error) {
      const code = codeOf(error);
      if (code !== "unauthenticated") setNotice("Couldn't revoke. Try again.");
    } finally {
      setBusy(false);
      void refresh();
    }
  };
  const listed = state.data?.credentials;
  return (
    <section className="settings-section" aria-labelledby="agents-heading">
      <h2 id="agents-heading">Connected agents</h2>
      <p className="body muted">
        Credentials that let agents outside cab, such as Claude Code or Codex,
        reach it through cab-assistant mcp. Read only can look; read and write
        can also ask decisions and start threads.
      </p>
      {issued ? (
        <IssuedToken issued={issued} onDone={() => setIssued(null)} />
      ) : (
        <IssueForm
          client={client}
          session={session}
          onIssued={setIssued}
          // After any outcome: one whose response was lost may still have issued a credential.
          onSettled={() => void refresh()}
        />
      )}
      {notice && (
        <Alert variant="destructive" role="alert">
          <p className="body">{notice}</p>
        </Alert>
      )}
      {listed && state.error && (
        <ResourceStatus
          state={state}
          retry={() => void refresh()}
          label="Credentials"
        />
      )}
      {!listed ? (
        <ResourceStatus
          state={state}
          retry={() => void refresh()}
          label="Credentials"
        />
      ) : listed.length === 0 ? (
        <p className="body muted">No credentials yet.</p>
      ) : (
        <ul
          className="thread-rows settings-credentials"
          aria-label="Credentials"
        >
          {listed.map((credential) => {
            const status = credentialStateLabels[credential.state];
            return (
              <li key={credential.id} className="settings-credential">
                <p className="body">{credential.name}</p>
                <p className="metadata watch-meta">
                  <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
                  <span>{scopeLabels[credential.scope]}</span>
                  <span>{credentialApps(credential)}</span>
                  <span className="muted">{credentialDates(credential)}</span>
                </p>
                <p className="metadata muted">
                  {credentialInterruptions(credential.interruptions)}
                </p>
                {credential.state === "active" && (
                  <CredentialSources
                    // A saved change re-keys it, so its boxes start from what was saved.
                    key={credential.apps.join()}
                    client={client}
                    session={session}
                    credential={credential}
                    onSaved={refresh}
                  />
                )}
                {credential.state === "active" && (
                  <CredentialDelivery
                    client={client}
                    session={session}
                    credential={credential}
                    onSaved={refresh}
                  />
                )}
                {credential.state === "active" && (
                  <div className="decision-actions">
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={busy}
                      aria-label={`Revoke ${credential.name}`}
                      onClick={(event) => {
                        opener.current = event.currentTarget;
                        setRevoking(credential);
                      }}
                    >
                      Revoke
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <dialog
        ref={confirm}
        className="watch-confirm"
        aria-labelledby="revoke-title"
        aria-describedby="revoke-body"
        onClose={() => {
          setRevoking(null);
          opener.current?.focus();
        }}
      >
        <h2 id="revoke-title" className="settings-revoke-title">
          Revoke {revoking?.name ?? "this credential"}?
        </h2>
        <p id="revoke-body" className="body">
          Agents using it lose access at once. This can't be undone: to
          reconnect them, issue a new credential.
        </p>
        <div className="decision-actions">
          <Button
            type="button"
            variant="secondary"
            // The safe choice has focus first.
            autoFocus
            onClick={() => confirm.current?.close()}
          >
            Keep credential
          </Button>
          <Button
            type="button"
            variant="destructive"
            onClick={() => {
              const credential = revoking;
              confirm.current?.close();
              if (credential) void revoke(credential);
            }}
          >
            Revoke
          </Button>
        </div>
      </dialog>
    </section>
  );
}

/** The apps an active credential's asks may name: checked as saved, changed in place. */
function CredentialSources({
  client,
  session,
  credential,
  onSaved,
}: {
  client: AssistantClient;
  session: Session;
  credential: AssistantCredential;
  onSaved: () => Promise<void>;
}) {
  const [apps, setApps] = useState<OutsideApp[]>(credential.apps);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const changed = apps.join() !== credential.apps.join();
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      await client.setCredentialApps(credential.id, apps, session.csrfToken);
      // Held disabled until the saved apps are read back, so no edit is lost to it.
      await onSaved();
    } catch (error) {
      const code = codeOf(error);
      // The boxes stay as checked, to correct and save again.
      if (code !== "unauthenticated") setNotice(credentialAppsRefusal(code));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="settings-form" onSubmit={save}>
      <AppChoices
        legend={`Sources ${credential.name} may name`}
        apps={apps}
        onChange={setApps}
        disabled={busy}
      />
      {notice && (
        <Alert variant="destructive" role="alert">
          <p className="body">{notice}</p>
        </Alert>
      )}
      {changed && (
        <div className="decision-actions">
          <Button type="submit" variant="secondary" disabled={busy}>
            Save sources
          </Button>
        </div>
      )}
    </form>
  );
}

/** How an active credential's at-risk asks reach the operator: saved as soon as it changes. */
function CredentialDelivery({
  client,
  session,
  credential,
  onSaved,
}: {
  client: AssistantClient;
  session: Session;
  credential: AssistantCredential;
  onSaved: () => Promise<void>;
}) {
  const id = useId();
  // The choice being saved; otherwise the select shows what was last read back.
  const [pending, setPending] = useState<
    AssistantCredential["delivery"] | null
  >(null);
  const [notice, setNotice] = useState<string | null>(null);
  const save = async (next: AssistantCredential["delivery"]) => {
    if (pending !== null) return;
    setPending(next);
    setNotice(null);
    try {
      await client.setCredentialDelivery(
        credential.id,
        next,
        session.csrfToken,
      );
    } catch (error) {
      const code = codeOf(error);
      if (code !== "unauthenticated")
        setNotice(credentialDeliveryRefusal(code));
    } finally {
      // Read back either way: a lost response may have saved, and a refusal may mean it's revoked.
      await onSaved();
      setPending(null);
    }
  };
  return (
    <div className="settings-form">
      <label className="field body" htmlFor={id}>
        Delivery for {credential.name}
        <select
          id={id}
          data-slot="native-select"
          value={pending ?? credential.delivery}
          // Not disabled, so the select keeps focus while it saves.
          aria-busy={pending !== null}
          onChange={(event) =>
            void save(event.target.value as AssistantCredential["delivery"])
          }
        >
          {credentialDeliveryOptions.map((option) => (
            <option key={option} value={option}>
              {deliveryLabels[option]}
            </option>
          ))}
        </select>
      </label>
      {notice && (
        <Alert variant="destructive" role="alert">
          <p className="body">{notice}</p>
        </Alert>
      )}
    </div>
  );
}

/** A checkbox per source app, in the order cab lists them. */
function AppChoices({
  legend,
  apps,
  onChange,
  disabled = false,
}: {
  legend: string;
  apps: OutsideApp[];
  onChange: (apps: OutsideApp[]) => void;
  disabled?: boolean;
}) {
  return (
    <fieldset className="settings-fields" disabled={disabled}>
      <legend className="body">{legend}</legend>
      {outsideApps.map((app) => (
        <label key={app} className="body">
          <input
            type="checkbox"
            checked={apps.includes(app)}
            onChange={(event) =>
              onChange(
                outsideApps.filter((a) =>
                  a === app ? event.target.checked : apps.includes(a),
                ),
              )
            }
          />{" "}
          {sourceAppLabels[app]}
        </label>
      ))}
    </fieldset>
  );
}

function IssueForm({
  client,
  session,
  onIssued,
  onSettled,
}: {
  client: AssistantClient;
  session: Session;
  onIssued: (issued: AssistantCredentialIssued) => void;
  onSettled: () => void;
}) {
  const [name, setName] = useState("");
  const [scope, setScope] = useState<"read" | "read-write">("read-write");
  const [apps, setApps] = useState<OutsideApp[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      onIssued(
        await client.issueCredential(
          { name: name.trim(), scope, apps },
          session.csrfToken,
        ),
      );
    } catch (error) {
      const code = codeOf(error);
      if (code !== "unauthenticated")
        setNotice(settingsRefusal("credential", code));
    } finally {
      setBusy(false);
      onSettled();
    }
  };
  return (
    <form className="settings-form" onSubmit={submit}>
      <fieldset className="settings-fields" disabled={busy}>
        <label className="field body" htmlFor="credential-name">
          Name
          <input
            id="credential-name"
            data-slot="input"
            value={name}
            maxLength={64}
            placeholder="Claude Code on my laptop"
            onChange={(event) => setName(event.target.value)}
            required
          />
        </label>
        <label className="field body" htmlFor="credential-scope">
          Access
          <select
            id="credential-scope"
            data-slot="native-select"
            value={scope}
            onChange={(event) =>
              setScope(event.target.value === "read" ? "read" : "read-write")
            }
          >
            <option value="read-write">{scopeLabels["read-write"]}</option>
            <option value="read">{scopeLabels.read}</option>
          </select>
        </label>
        <AppChoices
          legend="Sources its decisions may name, to open them from Today"
          apps={apps}
          onChange={setApps}
        />
      </fieldset>
      {notice && (
        <Alert variant="destructive" role="alert">
          <p className="body">{notice}</p>
        </Alert>
      )}
      <div className="decision-actions">
        <Button type="submit" disabled={busy || !name.trim()}>
          Issue credential
        </Button>
      </div>
    </form>
  );
}

/** A new credential's token and setup, shown this once; Done forgets them. */
function IssuedToken({
  issued,
  onDone,
}: {
  issued: AssistantCredentialIssued;
  onDone: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  const setup = issued.setup;
  return (
    <div className="settings-issued">
      <h3 ref={heading} tabIndex={-1}>
        {issued.credential.name}: copy its token now
      </h3>
      <p className="body">
        cab shows this token once. Done forgets it; if it's lost, revoke the
        credential and issue another.
      </p>
      <Copyable label="Token" text={issued.token} />
      {setup && (
        <>
          <p className="body">
            Save the token to <code>{setup.tokenFile}</code>, readable only by
            you (<code>chmod 600</code>), then connect an agent with it.
          </p>
          <Copyable label="Claude Code command" text={setup.claude} />
          <Copyable label="Codex ~/.codex/config.toml" text={setup.codex} />
        </>
      )}
      <div className="decision-actions">
        <Button type="button" onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
  );
}

function Copyable({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState<string | null>(null);
  return (
    <div className="settings-copy">
      <p className="metadata">{label}</p>
      <pre className="settings-copy-text">{text}</pre>
      <div className="decision-actions">
        <Button
          type="button"
          variant="secondary"
          aria-label={`Copy ${label}`}
          onClick={() =>
            // Clipboard is missing outside a secure context: that rejects too.
            Promise.resolve()
              .then(() => navigator.clipboard.writeText(text))
              .then(
                () => setCopied("Copied."),
                () => setCopied("Couldn't copy. Select the text instead."),
              )
          }
        >
          Copy
        </Button>
        <p className="metadata" role="status">
          {copied}
        </p>
      </div>
    </div>
  );
}
