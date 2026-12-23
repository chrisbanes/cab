import { CircleDashed } from "lucide-react";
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
  type AssistantHostConnection,
  type CheckIns,
  credentialDeliverySchema,
  mcpClientSchema,
  type OutsideApp,
  outsideAppSchema,
  type Session,
} from "../../server/contracts.js";
import { type McpClient, mcpClients } from "../../server/mcp-setup.js";
import { ClientError } from "./api.js";
import type { AssistantClient } from "./assistant-api.js";
import { Button, ResourceStatus, StatusBadge, When } from "./components.js";
import { browserSubscription, Notifications } from "./notifications.js";
import { RepositorySettings } from "./repository-settings.js";
import { useResource } from "./resource.js";
import {
  alertsUnavailableMessage,
  checkInSummary,
  credentialApps,
  credentialAppsRefusal,
  credentialConnection,
  credentialDates,
  credentialDeliveryRefusal,
  credentialInterruptions,
  credentialState,
  deliveryLabels,
  hostConnectionConfirmation,
  hostConnectionResult,
  loopbackOriginNote,
  parseTimes,
  pushServiceName,
  remoteConnectCommand,
  remoteDisconnectConfirmation,
  scopeLabels,
  settingsRefusal,
  type WeekendMode,
  weekendMode,
} from "./settings-presentation.js";
import { fullDate } from "./date-presentation.js";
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
 * Settings: check-in times, alerts on this browser, the repositories whose tasks cab keeps, and
 * the credentials agents outside cab connect with. Check-ins are written to config.json, as `cab-assistant init` writes them.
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
      <NotificationSettings client={client} session={session} />
      <RepositorySettings client={client} session={session} />
      <ConnectedAgents client={client} session={session} />
    </div>
  );
}

/** Alerts on this browser, then every browser with alerts on, each other one with Turn off. */
function NotificationSettings({
  client,
  session,
}: {
  client: AssistantClient;
  session: Session;
}) {
  const loader = useCallback(async () => {
    // A failed lookup still lists the browsers; this one just isn't marked.
    const own = pushSupported()
      ? await browserSubscription().catch(() => null)
      : null;
    return client.listPush(own?.endpoint, session.csrfToken);
  }, [client, session.csrfToken]);
  const { state, refresh } = useResource(
    `${session.csrfToken}:browsers`,
    loader,
  );
  const [busy, setBusy] = useState(false);
  /** The browser whose last Turn off failed. */
  const [failed, setFailed] = useState<string | null>(null);
  const [attempts, setAttempts] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);

  const turnOff = async (id: string) => {
    setBusy(true);
    setFailed(null);
    try {
      await client.revokePushById(id, session.csrfToken);
      // The pressed button leaves with its row.
      heading.current?.focus();
    } catch (error) {
      if (codeOf(error) !== "unauthenticated") setFailed(id);
    } finally {
      setBusy(false);
      // An unmarked row can be this browser's.
      setAttempts((n) => n + 1);
      void refresh();
    }
  };

  const browsers = state.data?.subscriptions;
  return (
    <section className="settings-section" aria-labelledby="alerts-heading">
      <h2 id="alerts-heading" className="section-heading">
        Notifications
      </h2>
      <p className="body muted">
        Alerts for time-sensitive decisions on this browser.
      </p>
      {pushSupported() ? (
        <Notifications
          client={client}
          session={session}
          onChange={() => void refresh()}
          recheck={attempts}
        />
      ) : (
        <p className="body" role="status">
          {alertsUnavailableMessage({
            secureContext: window.isSecureContext,
            ios: onIos(),
            standalone: standalone(),
          })}
        </p>
      )}
      <h3 id="browsers-heading" ref={heading} tabIndex={-1}>
        Browsers with alerts on
      </h3>
      <ResourceStatus
        state={state}
        retry={() => void refresh()}
        label="Browsers"
      />
      {/* A lost answer may have turned it off: the list read since then decides. */}
      {!state.pending && browsers?.some(({ id }) => id === failed) && (
        <p className="metadata" role="alert">
          Couldn't turn alerts off for that browser. Try again.
        </p>
      )}
      {browsers &&
        (browsers.length === 0 ? (
          <p className="body muted">No browser has alerts on.</p>
        ) : (
          <ul className="settings-browsers" aria-labelledby="browsers-heading">
            {browsers.map(({ id, service, createdAt, thisBrowser }) => (
              <li key={id}>
                <div>
                  <p className="body">
                    {pushServiceName(service)}
                    {thisBrowser && <strong> · This browser</strong>}
                  </p>
                  <p className="metadata muted">
                    Turned on <When at={createdAt} />
                  </p>
                </div>
                {!thisBrowser && (
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={busy}
                    aria-label={`Turn off ${pushServiceName(service)}, turned on ${fullDate(createdAt)}`}
                    onClick={() => void turnOff(id)}
                  >
                    Turn off
                  </Button>
                )}
              </li>
            ))}
          </ul>
        ))}
    </section>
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
      <h2 id="check-ins-heading" className="section-heading">
        Check-ins
      </h2>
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

/** What the confirmation dialog asks before it acts. */
type Pending =
  | { kind: "revoke"; credential: AssistantCredential }
  | {
      kind: "host";
      action: "connect" | "disconnect";
      client: McpClient;
      /** The credential a disconnect confirmed: refused if the agent now holds another. */
      credentialId?: string;
    }
  | { kind: "remote"; credential: AssistantCredential; client: McpClient };

/** What a connect or disconnect did, shown until Done. */
type Outcome =
  | {
      kind: "host";
      action: "connect" | "disconnect";
      result: AssistantHostConnection;
    }
  | { kind: "remote"; client: McpClient };

/**
 * The bearer credentials agents outside cab connect with: listed without their tokens, issued
 * with the token shown once, and revoked for good after a confirmation. Connect agent sets up
 * Claude Code, Codex or Antigravity on cab's host after a confirmation, or issues a credential
 * and shows the command for another machine.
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
  /** What shows in place of the forms until Done: one at a time. */
  const [panel, setPanel] = useState<
    | { kind: "issued"; issued: AssistantCredentialIssued }
    | { kind: "remote"; client: McpClient; issued: AssistantCredentialIssued }
    | { kind: "outcome"; outcome: Outcome }
    | null
  >(null);
  const setOutcome = (outcome: Outcome) =>
    setPanel({ kind: "outcome", outcome });
  const [pending, setPending] = useState<Pending | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** One issue at a time, across both forms: a second would replace a token not yet seen. */
  const [issuing, setIssuing] = useState(false);
  const confirm = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (pending) confirm.current?.showModal();
  }, [pending]);

  const revoke = async (credential: AssistantCredential) => {
    setBusy(true);
    setNotice(null);
    try {
      await client.revokeCredential(credential.id, session.csrfToken);
      return true;
    } catch (error) {
      const code = codeOf(error);
      if (code !== "unauthenticated") setNotice("Couldn't revoke. Try again.");
      return false;
    } finally {
      setBusy(false);
      void refresh();
    }
  };
  const host = async ({
    action,
    client: agent,
    credentialId,
  }: Extract<Pending, { kind: "host" }>) => {
    setBusy(true);
    setNotice(null);
    try {
      const result = await client.hostConnection(
        action,
        credentialId === undefined
          ? { client: agent }
          : { client: agent, credentialId },
        session.csrfToken,
      );
      setOutcome({ kind: "host", action, result });
    } catch (error) {
      const code = codeOf(error);
      if (code !== "unauthenticated")
        setNotice(
          code === "command-outcome-unknown"
            ? `cab may have run ${action}. Check the list before trying again.`
            : code === "conflict"
              ? `${mcpClients[agent]}'s connection changed since this page loaded. Check the list, then try again.`
              : `Couldn't ${action} ${mcpClients[agent]}. Try again.`,
        );
    } finally {
      setBusy(false);
      void refresh();
    }
  };
  const act = async (what: Pending) => {
    if (what.kind === "revoke") await revoke(what.credential);
    else if (what.kind === "host") await host(what);
    else if (await revoke(what.credential))
      setOutcome({ kind: "remote", client: what.client });
  };
  const asked =
    pending?.kind === "host"
      ? {
          ...hostConnectionConfirmation(pending.client, pending.action),
          keep: "Cancel",
        }
      : pending?.kind === "remote"
        ? { ...remoteDisconnectConfirmation(pending.client), keep: "Cancel" }
        : {
            title: `Revoke ${pending?.credential.name ?? "this credential"}?`,
            body: "Agents using it lose access at once. This can't be undone: to reconnect them, issue a new credential.",
            confirm: "Revoke",
            keep: "Keep credential",
          };
  const listed = state.data?.credentials;
  const hostConnections = state.data?.hostConnections ?? [];
  return (
    <section className="settings-section" aria-labelledby="agents-heading">
      <h2 id="agents-heading" className="section-heading">
        Connected agents
      </h2>
      <p className="body muted">
        Credentials that let agents outside cab, such as Claude Code or Codex,
        reach it through cab-assistant mcp. Read only can look; read and write
        can also ask decisions and start threads.
      </p>
      {panel?.kind === "issued" ? (
        <IssuedToken issued={panel.issued} onDone={() => setPanel(null)} />
      ) : panel?.kind === "remote" ? (
        <RemoteToken
          agent={panel.client}
          issued={panel.issued}
          onDone={() => setPanel(null)}
        />
      ) : panel?.kind === "outcome" ? (
        <ConnectionOutcome
          outcome={panel.outcome}
          onDone={() => setPanel(null)}
        />
      ) : (
        <>
          <ConnectForm
            client={client}
            session={session}
            busy={busy}
            issuing={issuing}
            setIssuing={setIssuing}
            onHost={(agent, button) => {
              opener.current = button;
              setPending({ kind: "host", action: "connect", client: agent });
            }}
            onIssued={(agent, issued) =>
              setPanel({ kind: "remote", client: agent, issued })
            }
            onSettled={() => void refresh()}
          />
          <IssueForm
            client={client}
            session={session}
            issuing={issuing}
            setIssuing={setIssuing}
            onIssued={(issued) => setPanel({ kind: "issued", issued })}
            // After any outcome: one whose response was lost may still have issued a credential.
            onSettled={() => void refresh()}
          />
        </>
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
            const status = credentialState(credential);
            const connection = credentialConnection(
              credential,
              hostConnections,
            );
            return (
              <li key={credential.id} className="settings-credential">
                <p className="body">{credential.name}</p>
                <p className="metadata watch-meta">
                  <StatusBadge
                    tone={status.tone}
                    // Neutral has no symbol: a dashed circle marks a credential not yet used.
                    icon={
                      status.label === "Never used" ? CircleDashed : undefined
                    }
                  >
                    {status.label}
                  </StatusBadge>
                  {connection && (
                    <span>
                      {connection.where === "host"
                        ? "On this machine"
                        : "On another machine"}
                    </span>
                  )}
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
                {(credential.state === "active" || connection) && (
                  <div className="decision-actions">
                    {connection && (
                      <Button
                        type="button"
                        variant="secondary"
                        disabled={busy}
                        aria-label={
                          connection.where === "host"
                            ? `Disconnect ${credential.name} on this machine`
                            : `Disconnect ${credential.name}`
                        }
                        onClick={(event) => {
                          opener.current = event.currentTarget;
                          setPending(
                            connection.where === "host"
                              ? {
                                  kind: "host",
                                  action: "disconnect",
                                  client: connection.client,
                                  credentialId: credential.id,
                                }
                              : {
                                  kind: "remote",
                                  credential,
                                  client: connection.client,
                                },
                          );
                        }}
                      >
                        Disconnect
                      </Button>
                    )}
                    {credential.state === "active" &&
                      // Disconnecting a remote one revokes it; a host one can be revoked even
                      // when cab can't run its agent to disconnect it.
                      connection?.where !== "remote" && (
                        <Button
                          type="button"
                          variant="secondary"
                          disabled={busy}
                          aria-label={`Revoke ${credential.name}`}
                          onClick={(event) => {
                            opener.current = event.currentTarget;
                            setPending({ kind: "revoke", credential });
                          }}
                        >
                          Revoke
                        </Button>
                      )}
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
        aria-labelledby="agents-confirm-title"
        aria-describedby="agents-confirm-body"
        onClose={() => {
          setPending(null);
          opener.current?.focus();
        }}
      >
        <h2
          id="agents-confirm-title"
          className="section-heading settings-revoke-title"
        >
          {asked.title}
        </h2>
        <p id="agents-confirm-body" className="body">
          {asked.body}
        </p>
        <div className="decision-actions">
          <Button
            type="button"
            variant="secondary"
            // The safe choice has focus first.
            autoFocus
            onClick={() => confirm.current?.close()}
          >
            {asked.keep}
          </Button>
          <Button
            type="button"
            variant={
              pending?.kind === "host" && pending.action === "connect"
                ? "primary"
                : "destructive"
            }
            onClick={() => {
              const what = pending;
              confirm.current?.close();
              if (what) void act(what);
            }}
          >
            {asked.confirm}
          </Button>
        </div>
      </dialog>
    </section>
  );
}

/** Connect agent: an agent, and cab's host or another machine. */
function ConnectForm({
  client,
  session,
  busy,
  issuing,
  setIssuing,
  onHost,
  onIssued,
  onSettled,
}: {
  client: AssistantClient;
  session: Session;
  busy: boolean;
  issuing: boolean;
  setIssuing: (issuing: boolean) => void;
  onHost: (agent: McpClient, button: HTMLElement | null) => void;
  onIssued: (agent: McpClient, issued: AssistantCredentialIssued) => void;
  onSettled: () => void;
}) {
  const [agent, setAgent] = useState<McpClient>("claude");
  const [where, setWhere] = useState<"host" | "remote">("host");
  const [notice, setNotice] = useState<string | null>(null);
  const submitter = useRef<HTMLButtonElement>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setNotice(null);
    if (where === "host") return onHost(agent, submitter.current);
    setIssuing(true);
    try {
      onIssued(
        agent,
        await client.issueCredential(
          { name: mcpClients[agent], scope: "read-write" },
          session.csrfToken,
        ),
      );
    } catch (error) {
      const code = codeOf(error);
      if (code !== "unauthenticated")
        setNotice(settingsRefusal("credential", code));
    } finally {
      setIssuing(false);
      onSettled();
    }
  };
  return (
    <form
      className="settings-form"
      aria-labelledby="connect-agent-heading"
      onSubmit={submit}
    >
      <h3 id="connect-agent-heading">Connect agent</h3>
      <fieldset className="settings-fields" disabled={busy || issuing}>
        <label className="field body" htmlFor="connect-agent">
          Agent
          <select
            id="connect-agent"
            data-slot="native-select"
            value={agent}
            onChange={(event) =>
              setAgent(mcpClientSchema.parse(event.target.value))
            }
          >
            {mcpClientSchema.options.map((option) => (
              <option key={option} value={option}>
                {mcpClients[option]}
              </option>
            ))}
          </select>
        </label>
        <label className="field body" htmlFor="connect-where">
          Where it runs
          <select
            id="connect-where"
            data-slot="native-select"
            value={where}
            onChange={(event) =>
              setWhere(event.target.value === "remote" ? "remote" : "host")
            }
          >
            <option value="host">This machine, where cab runs</option>
            <option value="remote">Another machine</option>
          </select>
        </label>
      </fieldset>
      {notice && (
        <Alert variant="destructive" role="alert">
          <p className="body">{notice}</p>
        </Alert>
      )}
      <div className="decision-actions">
        <Button ref={submitter} type="submit" disabled={busy || issuing}>
          Connect agent
        </Button>
      </div>
    </form>
  );
}

/** A credential for an agent on another machine: its token, shown this once, and the command. */
function RemoteToken({
  agent,
  issued,
  onDone,
}: {
  agent: McpClient;
  issued: AssistantCredentialIssued;
  onDone: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  return (
    <div className="settings-issued">
      <h3 ref={heading} tabIndex={-1}>
        {mcpClients[agent]}: connect it on the other machine
      </h3>
      <p className="body">
        cab shows this token once. On the machine {mcpClients[agent]} runs on,
        run the command and paste the token when it asks. Done forgets it; if
        it's lost, revoke the credential and connect again.
      </p>
      <Copyable label="Token" text={issued.token} />
      <Copyable
        label="Command"
        text={remoteConnectCommand(agent, window.location.origin)}
      />
      {loopbackOriginNote(window.location.origin) && (
        <p className="body muted">
          {loopbackOriginNote(window.location.origin)}
        </p>
      )}
      <div className="decision-actions">
        <Button type="button" onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
  );
}

/** What a connect or disconnect did, step by step, or the command to run instead. */
function ConnectionOutcome({
  outcome,
  onDone,
}: {
  outcome: Outcome;
  onDone: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: each new outcome takes focus, so its result is read out.
  useEffect(() => heading.current?.focus(), [outcome]);
  const command =
    outcome.kind === "remote"
      ? `cab-assistant disconnect ${outcome.client}`
      : outcome.result.command;
  return (
    <div className="settings-issued">
      <h3 ref={heading} tabIndex={-1}>
        {outcome.kind === "remote"
          ? `${mcpClients[outcome.client]}'s credential is revoked. Run this on its machine to remove the rest.`
          : hostConnectionResult(outcome.result, outcome.action)}
      </h3>
      {outcome.kind === "host" && outcome.result.steps.length > 0 && (
        <ul className="body" aria-label="Steps">
          {outcome.result.steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ul>
      )}
      {command && <Copyable label="Command" text={command} />}
      <div className="decision-actions">
        <Button type="button" onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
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
  issuing: busy,
  setIssuing: setBusy,
  onIssued,
  onSettled,
}: {
  client: AssistantClient;
  session: Session;
  issuing: boolean;
  setIssuing: (issuing: boolean) => void;
  onIssued: (issued: AssistantCredentialIssued) => void;
  onSettled: () => void;
}) {
  const [name, setName] = useState("");
  const [scope, setScope] = useState<"read" | "read-write">("read-write");
  const [apps, setApps] = useState<OutsideApp[]>([]);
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
        <Button
          type="submit"
          variant="secondary"
          disabled={busy || !name.trim()}
        >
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
