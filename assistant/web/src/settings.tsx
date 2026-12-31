import { ChevronDown, CircleDashed, Plus, X } from "lucide-react";
import {
  type FormEvent,
  type ReactNode,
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
import { AgentAvatar } from "./agent-glyphs.js";
import {
  Button,
  FormDialog,
  ResourceStatus,
  StatusBadge,
  When,
} from "./components.js";
import {
  browserSubscription,
  Notifications,
  pushSupported,
} from "./notifications.js";
import { RepositorySettings } from "./repository-settings.js";
import { useResource } from "./resource.js";
import {
  alertsUnavailableMessage,
  checkInSummary,
  credentialAppsRefusal,
  credentialConnection,
  credentialDates,
  credentialDeliveryRefusal,
  credentialInterruptions,
  credentialState,
  credentialSummary,
  deliveryLabels,
  hostConnectionConfirmation,
  hostConnectionResult,
  loopbackOriginNote,
  pushServiceName,
  remoteConnectCommand,
  remoteDisconnectConfirmation,
  scopeLabels,
  settingsRefusal,
  timeZoneOptions,
  type WeekendMode,
  weekendMode,
} from "./settings-presentation.js";
import { fullDate } from "./date-presentation.js";
import { macMode } from "./mac-app.js";
import { ThisMac } from "./mac-settings.js";
import { onIos } from "./platform.js";
import { cardFrame, sourceAppLabels } from "./decision-presentation.js";

import { Alert } from "./ui/alert.js";
import { Button as IconButton } from "./ui/button.js";

const outsideApps = outsideAppSchema.options;
const credentialDeliveryOptions = credentialDeliverySchema.options;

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
        Edits apply at once; config.json and the CLI see the same values.
      </p>
      {macMode && <ThisMac />}
      <CheckInSettings client={client} session={session} />
      <NotificationSettings client={client} session={session} />
      <RepositorySettings client={client} session={session} />
      <ConnectedAgents client={client} session={session} />
      <SignIns client={client} session={session} />
    </div>
  );
}

/** Signs every other browser and app out, after a confirmation; this one stays signed in. */
function SignIns({
  client,
  session,
}: {
  client: AssistantClient;
  session: Session;
}) {
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<"done" | "failed" | null>(null);
  const confirm = useRef<HTMLDialogElement>(null);

  const signOutOthers = async () => {
    setBusy(true);
    setOutcome(null);
    try {
      await client.logoutOthers(session.csrfToken);
      setOutcome("done");
    } catch (error) {
      if (codeOf(error) !== "unauthenticated") setOutcome("failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="settings-section" aria-labelledby="sign-ins-heading">
      <header>
        <h2 id="sign-ins-heading" className="section-heading">
          Sign-ins
        </h2>
        <p className="metadata muted">
          Sign out every other browser and app, such as one on a lost device.
          This doesn't revoke agents' credentials, which Connected agents does,
          or turn off alerts on a device, which Notifications does.
        </p>
      </header>
      <div className="settings-content">
        {outcome === "done" && (
          <p className="body" role="status">
            Every other sign-in has ended.
          </p>
        )}
        {outcome === "failed" && (
          <p className="metadata" role="alert">
            Couldn't sign out everywhere else. Try again.
          </p>
        )}
        <div>
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={() => confirm.current?.showModal()}
          >
            Sign out everywhere
          </Button>
        </div>
      </div>
      <dialog
        ref={confirm}
        className="watch-confirm"
        aria-labelledby="sign-ins-confirm-title"
        aria-describedby="sign-ins-confirm-body"
      >
        <h2
          id="sign-ins-confirm-title"
          className="section-heading settings-revoke-title"
        >
          Sign out everywhere?
        </h2>
        <p id="sign-ins-confirm-body" className="body">
          Every other browser and app signed in to cab must sign in again. This
          one stays signed in. Agents' credentials and alerts on a device are
          not affected.
        </p>
        <div className="decision-actions">
          <Button
            type="button"
            variant="secondary"
            autoFocus
            onClick={() => confirm.current?.close()}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="destructive"
            onClick={() => {
              confirm.current?.close();
              void signOutOthers();
            }}
          >
            Sign out everywhere
          </Button>
        </div>
      </dialog>
    </section>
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
  const own = browsers?.find(({ thisBrowser }) => thisBrowser);
  const others = browsers?.filter(({ thisBrowser }) => !thisBrowser) ?? [];
  return (
    <section className="settings-section" aria-labelledby="alerts-heading">
      <header>
        <h2
          id="alerts-heading"
          ref={heading}
          tabIndex={-1}
          className="section-heading"
        >
          Notifications
        </h2>
        <p className="metadata muted">
          {macMode
            ? "Browsers and Dock apps that alert you too. Turn off one on this Mac, or each alert comes twice."
            : "Alerts for time-sensitive decisions, on this browser and every other with alerts on."}
        </p>
      </header>
      <div className="settings-content">
        {!macMode && !pushSupported() && (
          <p className="body" role="status">
            {alertsUnavailableMessage({
              secureContext: window.isSecureContext,
              ios: onIos(),
              standalone: standalone(),
            })}
          </p>
        )}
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
        <div className="settings-card">
          {pushSupported() && (
            <Notifications
              client={client}
              session={session}
              onChange={() => void refresh()}
              recheck={attempts}
              detail={
                own && (
                  <>
                    {pushServiceName(own.service)} · turned on{" "}
                    <When at={own.createdAt} />
                  </>
                )
              }
            />
          )}
          {others.length > 0 && (
            <ul aria-label="Other browsers with alerts on">
              {others.map(({ id, service, createdAt }) => (
                <li key={id} className="settings-item">
                  <div className="settings-row">
                    <div className="settings-row-main">
                      <h3>{pushServiceName(service)}</h3>
                      <p className="metadata">
                        Turned on <When at={createdAt} />
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={busy}
                      aria-label={`Turn off ${pushServiceName(service)}, turned on ${fullDate(createdAt)}`}
                      onClick={() => void turnOff(id)}
                    >
                      Turn off
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
        {browsers?.length === 0 && (
          <p className="body muted">No browser has alerts on.</p>
        )}
      </div>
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
  // Null until it has been opened, so that only closing it moves focus to Edit.
  const [editing, setEditing] = useState<boolean | null>(null);
  // What a save answered with, shown until it has been read back.
  const [answered, setAnswered] = useState<AssistantCheckInSettings | null>(
    null,
  );
  const settings =
    state.status === "fresh" ? state.data : (answered ?? state.data);
  const summary =
    settings && checkInSummary(settings.checkIns, settings.systemTimeZone);
  return (
    <section className="settings-section" aria-labelledby="check-ins-heading">
      <header>
        <h2 id="check-ins-heading" className="section-heading">
          Check-ins
        </h2>
        <p className="metadata muted">
          When you look at cab. A decision that can't wait until the next
          check-in alerts you.
        </p>
      </header>
      <div className="settings-content">
        {!state.data && state.error === "config-invalid" ? (
          <Alert variant="destructive" role="alert">
            <p className="body">
              {settingsRefusal("check-ins", "config-invalid")}
            </p>
          </Alert>
        ) : (
          (!state.data || state.error) && (
            // A failed refresh keeps the last data: say so, and offer another read.
            <ResourceStatus
              state={state}
              retry={() => void refresh()}
              label="Check-ins"
            />
          )
        )}
        {settings && summary && (
          <div className="settings-card">
            <div className="settings-item" data-open={editing || undefined}>
              <div className="settings-row">
                <div className="settings-row-main" role="status">
                  <h3>{summary.title}</h3>
                  <p className="metadata">{summary.detail}</p>
                </div>
                {!editing && (
                  <Button
                    type="button"
                    variant="secondary"
                    aria-label="Edit check-ins"
                    autoFocus={editing === false}
                    onClick={() => setEditing(true)}
                  >
                    Edit
                  </Button>
                )}
              </div>
              {editing && (
                <CheckInForm
                  settings={settings}
                  client={client}
                  session={session}
                  onSaved={(next) => {
                    setAnswered(next);
                    return refresh();
                  }}
                  onClose={() => setEditing(false)}
                />
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

/** A check-in time being edited: `HH:MM`, or empty until one is picked. */
interface TimeField {
  key: number;
  value: string;
}
const timeFields = (times: readonly string[]): TimeField[] =>
  times.map((value, key) => ({ key, value }));

/** Check-in times as native time fields, each with its remove button, and Add time. */
function TimeFields({
  day,
  times,
  onChange,
  focusFirst = false,
}: {
  day: "Weekday" | "Weekend";
  times: TimeField[];
  onChange: (times: TimeField[]) => void;
  /** Focus the first field as the form opens. */
  focusFirst?: boolean;
}) {
  /** The field that takes focus as it appears: the form's first, then each one added. */
  const [focused, setFocused] = useState<number | null>(focusFirst ? 0 : null);
  const add = useRef<HTMLButtonElement>(null);
  return (
    <div className="check-in-times">
      {times.map(({ key, value }, index) => (
        <span key={key} className="check-in-time">
          <input
            type="time"
            data-slot="input"
            aria-label={`${day} check-in ${index + 1}`}
            value={value}
            // biome-ignore lint/a11y/noAutofocus: the operator just pressed Edit or Add time to type one.
            autoFocus={key === focused}
            onChange={(event) =>
              onChange(
                times.map((time) =>
                  time.key === key ? { key, value: event.target.value } : time,
                ),
              )
            }
            required
          />
          <IconButton
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Remove ${day.toLowerCase()} check-in ${index + 1}`}
            title="Remove"
            onClick={() => {
              // The last one is only emptied: with none left, a saved list would mean no check-ins.
              onChange(
                times.length > 1
                  ? times.filter((time) => time.key !== key)
                  : [{ key, value: "" }],
              );
              // The pressed button leaves with its time.
              add.current?.focus();
            }}
          >
            <X aria-hidden="true" />
          </IconButton>
        </span>
      ))}
      <Button
        ref={add}
        type="button"
        variant="ghost"
        aria-label={`Add ${day.toLowerCase()} time`}
        onClick={() => {
          const key = Math.max(...times.map((time) => time.key)) + 1;
          setFocused(key);
          onChange([...times, { key, value: "" }]);
        }}
      >
        <Plus aria-hidden="true" />
        Add time
      </Button>
    </div>
  );
}

function CheckInForm({
  settings,
  client,
  session,
  onSaved,
  onClose,
}: {
  settings: AssistantCheckInSettings;
  client: AssistantClient;
  session: Session;
  onSaved: (settings: AssistantCheckInSettings) => Promise<void>;
  onClose: () => void;
}) {
  const saved = settings.checkIns;
  const [weekdays, setWeekdays] = useState(timeFields(saved?.weekdays ?? [""]));
  const [mode, setMode] = useState<WeekendMode>(weekendMode(saved));
  const [weekends, setWeekends] = useState(
    timeFields(saved?.weekends?.length ? saved.weekends : [""]),
  );
  const [timeZone, setTimeZone] = useState(saved?.timeZone ?? "");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const id = useId();

  const save = async (checkIns: CheckIns | null) => {
    setBusy(true);
    setNotice(null);
    try {
      await onSaved(await client.setCheckIns({ checkIns }, session.csrfToken));
      onClose();
    } catch (error) {
      const code = codeOf(error);
      // The fields stay as they are, to correct and save again.
      if (code !== "unauthenticated")
        setNotice(settingsRefusal("check-ins", code));
    } finally {
      setBusy(false);
    }
  };
  const values = (times: TimeField[]) => times.map(({ value }) => value).sort();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void save({
      weekdays: values(weekdays),
      ...(mode === "none"
        ? { weekends: [] }
        : mode === "custom"
          ? { weekends: values(weekends) }
          : {}),
      ...(timeZone ? { timeZone } : {}),
    });
  };
  return (
    <form
      className="settings-more"
      aria-label="Edit check-ins"
      onSubmit={submit}
    >
      <fieldset className="settings-fields" disabled={busy}>
        <div className="field body">
          Weekdays
          <TimeFields
            day="Weekday"
            times={weekdays}
            onChange={setWeekdays}
            focusFirst
          />
        </div>
        <div className="field body">
          <label htmlFor={`${id}-weekends`}>Weekends</label>
          <select
            id={`${id}-weekends`}
            data-slot="native-select"
            value={mode}
            onChange={(event) => setMode(event.target.value as WeekendMode)}
          >
            <option value="same">Same as weekdays</option>
            <option value="none">No check-ins</option>
            <option value="custom">Their own times</option>
          </select>
          {mode === "custom" && (
            <TimeFields day="Weekend" times={weekends} onChange={setWeekends} />
          )}
        </div>
        <label className="field body" htmlFor={`${id}-zone`}>
          Time zone
          <select
            id={`${id}-zone`}
            data-slot="native-select"
            value={timeZone}
            onChange={(event) => setTimeZone(event.target.value)}
          >
            <option value="">{settings.systemTimeZone} (system)</option>
            {timeZoneOptions(saved?.timeZone).map((zone) => (
              <option key={zone} value={zone}>
                {zone}
              </option>
            ))}
          </select>
        </label>
      </fieldset>
      {notice && (
        <Alert variant="destructive" role="alert">
          <p className="body">{notice}</p>
        </Alert>
      )}
      <div className="decision-actions settings-actions">
        <p className="metadata muted">Times use this device's clock format.</p>
        {saved && (
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={() => void save(null)}
          >
            Clear check-ins
          </Button>
        )}
        <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy}>
          Save check-ins
        </Button>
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
  /** The form open in the dialog, which a panel then takes the place of. */
  const [form, setForm] = useState<"connect" | "issue" | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** One issue at a time, across both forms: a second would replace a token not yet seen. */
  const [issuing, setIssuing] = useState(false);
  const confirm = useRef<HTMLDialogElement>(null);
  /** What opened the confirmation, and what opened the dialog: each gets focus back. */
  const opener = useRef<HTMLElement | null>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const open = (next: "connect" | "issue", button: HTMLElement) => {
    returnTo.current = button;
    setNotice(null);
    setForm(next);
  };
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
    // The row's button may leave with what it did; its fold button stays.
    const connecting = what.kind === "host" && what.action === "connect";
    if (!connecting)
      returnTo.current = document.getElementById(
        `credential-more-${what.kind === "host" ? what.credentialId : what.credential.id}`,
      );
    if (what.kind === "revoke") await revoke(what.credential);
    else if (what.kind === "host") await host(what);
    else if (await revoke(what.credential))
      setOutcome({ kind: "remote", client: what.client });
    // The dialog takes it instead once an outcome opens there.
    if (!connecting) returnTo.current?.focus();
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
  // Keeps the notice: a revoke may have failed while the dialog was open.
  const close = () => {
    setForm(null);
    setPanel(null);
  };
  const failure = notice && (
    <Alert variant="destructive" role="alert">
      <p className="body">{notice}</p>
    </Alert>
  );
  return (
    <section className="settings-section" aria-labelledby="agents-heading">
      <header>
        <h2
          id="agents-heading"
          ref={heading}
          tabIndex={-1}
          className="section-heading"
        >
          Connected agents
        </h2>
        <p className="metadata muted">
          Credentials that let agents outside cab, such as Claude Code or Codex,
          reach it through cab-assistant mcp. Read only can look; read and write
          can also ask decisions and start threads. Delivery saves as you pick
          it.
        </p>
      </header>
      <div className="settings-content">
        {!form && !panel && failure}
        {(!listed || state.error) && (
          <ResourceStatus
            state={state}
            retry={() => void refresh()}
            label="Credentials"
          />
        )}
        {listed?.length === 0 && (
          <p className="body muted">No credentials yet.</p>
        )}
        {listed && listed.length > 0 && (
          <ul className="settings-card" aria-label="Credentials">
            {listed.map((credential) => (
              <CredentialRow
                key={credential.id}
                client={client}
                session={session}
                credential={credential}
                connection={credentialConnection(credential, hostConnections)}
                busy={busy}
                onSaved={refresh}
                onAsk={(what, button) => {
                  opener.current = button;
                  setPending(what);
                }}
              />
            ))}
          </ul>
        )}
        <div className="decision-actions">
          <Button
            type="button"
            variant="secondary"
            onClick={(event) => open("connect", event.currentTarget)}
          >
            <Plus aria-hidden="true" />
            Connect agent
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={(event) => open("issue", event.currentTarget)}
          >
            Issue credential
          </Button>
        </div>
      </div>
      {(form || panel) && (
        <FormDialog
          title={
            panel?.kind === "issued"
              ? `${panel.issued.credential.name}: copy its token now`
              : panel?.kind === "remote"
                ? `${mcpClients[panel.client]}: connect it on the other machine`
                : panel?.kind === "outcome"
                  ? outcomeTitle(panel.outcome)
                  : form === "connect"
                    ? "Connect agent"
                    : "Issue credential"
          }
          // Only Done forgets a token, and nothing closes over one still on its way.
          locked={
            busy ||
            issuing ||
            panel?.kind === "issued" ||
            panel?.kind === "remote"
          }
          returnTo={returnTo}
          fallback={heading}
          onClose={close}
        >
          {panel ? (
            <>
              <div className="form-dialog-content settings-issued">
                {panel.kind === "issued" ? (
                  <IssuedToken issued={panel.issued} />
                ) : panel.kind === "remote" ? (
                  <RemoteToken agent={panel.client} issued={panel.issued} />
                ) : (
                  <ConnectionOutcome outcome={panel.outcome} />
                )}
                {failure}
              </div>
              <footer>
                <Button type="button" onClick={close}>
                  Done
                </Button>
              </footer>
            </>
          ) : form === "connect" ? (
            <ConnectForm
              client={client}
              session={session}
              busy={busy}
              issuing={issuing}
              setIssuing={setIssuing}
              failure={failure}
              onCancel={close}
              onHost={(agent, button) => {
                opener.current = button;
                setPending({ kind: "host", action: "connect", client: agent });
              }}
              onIssued={(agent, issued) =>
                setPanel({ kind: "remote", client: agent, issued })
              }
              onSettled={() => void refresh()}
            />
          ) : (
            <IssueForm
              client={client}
              session={session}
              blocked={busy}
              issuing={issuing}
              setIssuing={setIssuing}
              failure={failure}
              onCancel={close}
              onIssued={(issued) => setPanel({ kind: "issued", issued })}
              // After any outcome: one whose response was lost may still have issued a credential.
              onSettled={() => void refresh()}
            />
          )}
        </FormDialog>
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

/** One credential: its delivery saved as it's picked, and the rest folded below it. */
function CredentialRow({
  client,
  session,
  credential,
  connection,
  busy,
  onSaved,
  onAsk,
}: {
  client: AssistantClient;
  session: Session;
  credential: AssistantCredential;
  connection: ReturnType<typeof credentialConnection>;
  busy: boolean;
  onSaved: () => Promise<void>;
  /** Opens the confirmation of what a button asks for. */
  onAsk: (what: Pending, button: HTMLElement) => void;
}) {
  const [open, setOpen] = useState(false);
  /** Why its delivery wasn't saved. */
  const [refused, setRefused] = useState<string | null>(null);
  const status = credentialState(credential, Date.now());
  const active = credential.state === "active";
  const more = `credential-more-${credential.id}`;
  return (
    <li className="settings-item" data-open={open || undefined}>
      <div className="settings-row">
        <AgentAvatar
          frame={cardFrame(
            {
              outside: { credentialId: credential.id, name: credential.name },
              createdAt: credential.createdAt,
            },
            Date.now(),
          )}
        />
        <div className="settings-row-main">
          <div className="settings-row-title">
            <h3>{credential.name}</h3>
            <StatusBadge
              tone={status.tone}
              // Neutral has no symbol: a dashed circle marks a credential not yet used.
              icon={status.label === "Never used" ? CircleDashed : undefined}
            >
              {status.label}
            </StatusBadge>
          </div>
          <p className="metadata">
            {credentialSummary(credential, connection?.where, Date.now())}
          </p>
        </div>
        {active && (
          <CredentialDelivery
            client={client}
            session={session}
            credential={credential}
            onSaved={onSaved}
            onRefused={setRefused}
          />
        )}
        <IconButton
          id={more}
          type="button"
          variant="ghost"
          size="icon"
          aria-label={`More for ${credential.name}`}
          aria-expanded={open}
          aria-controls={`${more}-details`}
          onClick={() => setOpen(!open)}
        >
          <ChevronDown aria-hidden="true" className="fold-chevron" />
        </IconButton>
      </div>
      {refused && (
        <Alert variant="destructive" role="alert">
          <p className="body">{refused}</p>
        </Alert>
      )}
      {/* Kept while folded, so sources checked but not saved stay. */}
      <div
        id={`${more}-details`}
        className="fold"
        data-open={open || undefined}
      >
        <div>
          <div className="settings-more">
            <p className="metadata">{credentialDates(credential)}</p>
            <p className="metadata">
              {credentialInterruptions(credential.interruptions)}
            </p>
            {active && (
              <CredentialSources
                // A saved change re-keys it, so its boxes start from what was saved.
                key={credential.apps.join()}
                client={client}
                session={session}
                credential={credential}
                onSaved={onSaved}
              />
            )}
            {(active || connection) && (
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
                    onClick={(event) =>
                      onAsk(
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
                        event.currentTarget,
                      )
                    }
                  >
                    Disconnect
                  </Button>
                )}
                {active &&
                  // Disconnecting a remote one revokes it; a host one can be revoked even
                  // when cab can't run its agent to disconnect it.
                  connection?.where !== "remote" && (
                    <Button
                      type="button"
                      variant="destructive"
                      disabled={busy}
                      aria-label={`Revoke ${credential.name}`}
                      onClick={(event) =>
                        onAsk(
                          { kind: "revoke", credential },
                          event.currentTarget,
                        )
                      }
                    >
                      Revoke
                    </Button>
                  )}
              </div>
            )}
          </div>
        </div>
      </div>
    </li>
  );
}

/** Connect agent: an agent, and cab's host or another machine. */
function ConnectForm({
  client,
  session,
  busy,
  issuing,
  setIssuing,
  failure,
  onCancel,
  onHost,
  onIssued,
  onSettled,
}: {
  client: AssistantClient;
  session: Session;
  busy: boolean;
  issuing: boolean;
  setIssuing: (issuing: boolean) => void;
  /** Why connecting on cab's host, or a revoke or disconnect still running, failed. */
  failure: ReactNode;
  onCancel: () => void;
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
    <form onSubmit={submit}>
      <fieldset className="form-dialog-content" disabled={busy || issuing}>
        <div className="form-dialog-pair">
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
        </div>
        <p className="metadata">
          On this machine cab sets it up for you and shows each step. On another
          machine cab shows a token once and the command to run there.
        </p>
        {notice && (
          <Alert variant="destructive" role="alert">
            <p className="body">{notice}</p>
          </Alert>
        )}
        {failure}
      </fieldset>
      <footer>
        <Button
          type="button"
          variant="ghost"
          disabled={busy || issuing}
          onClick={onCancel}
        >
          Cancel
        </Button>
        <Button ref={submitter} type="submit" disabled={busy || issuing}>
          Connect agent
        </Button>
      </footer>
    </form>
  );
}

/** A credential for an agent on another machine: its token, shown this once, and the command. */
function RemoteToken({
  agent,
  issued,
}: {
  agent: McpClient;
  issued: AssistantCredentialIssued;
}) {
  return (
    <>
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
    </>
  );
}

const outcomeTitle = (outcome: Outcome) =>
  outcome.kind === "remote"
    ? `${mcpClients[outcome.client]}'s credential is revoked. Run this on its machine to remove the rest.`
    : hostConnectionResult(outcome.result, outcome.action);

/** What a connect or disconnect did, step by step, or the command to run instead. */
function ConnectionOutcome({ outcome }: { outcome: Outcome }) {
  const command =
    outcome.kind === "remote"
      ? `cab-assistant disconnect ${outcome.client}`
      : outcome.result.command;
  return (
    <>
      {outcome.kind === "host" && outcome.result.steps.length > 0 && (
        <ul className="body" aria-label="Steps">
          {outcome.result.steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ul>
      )}
      {command && <Copyable label="Command" text={command} />}
    </>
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
        legend="Sources its decisions may name"
        label={`Sources ${credential.name} may name`}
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
  onRefused,
}: {
  client: AssistantClient;
  session: Session;
  credential: AssistantCredential;
  onSaved: () => Promise<void>;
  /** Says why it wasn't saved, or null as another save starts. */
  onRefused: (why: string | null) => void;
}) {
  // The choice being saved; otherwise the select shows what was last read back.
  const [pending, setPending] = useState<
    AssistantCredential["delivery"] | null
  >(null);
  const save = async (next: AssistantCredential["delivery"]) => {
    if (pending !== null) return;
    setPending(next);
    onRefused(null);
    try {
      await client.setCredentialDelivery(
        credential.id,
        next,
        session.csrfToken,
      );
    } catch (error) {
      const code = codeOf(error);
      if (code !== "unauthenticated")
        onRefused(credentialDeliveryRefusal(code));
    } finally {
      // Read back either way: a lost response may have saved, and a refusal may mean it's revoked.
      await onSaved();
      setPending(null);
    }
  };
  return (
    <div className="settings-row-controls settings-delivery">
      <select
        data-slot="native-select"
        aria-label={`Delivery for ${credential.name}`}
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
    </div>
  );
}

/** A checkbox per source app, in the order cab lists them. */
function AppChoices({
  legend,
  label,
  apps,
  onChange,
  disabled = false,
}: {
  legend: string;
  /** Its accessible name, where the legend alone doesn't say whose sources they are. */
  label?: string;
  apps: OutsideApp[];
  onChange: (apps: OutsideApp[]) => void;
  disabled?: boolean;
}) {
  return (
    <fieldset
      className="settings-sources"
      aria-label={label}
      disabled={disabled}
    >
      <legend className="body">{legend}</legend>
      {outsideApps.map((app) => (
        <label key={app} className="settings-check body">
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
          />
          {sourceAppLabels[app]}
        </label>
      ))}
    </fieldset>
  );
}

function IssueForm({
  client,
  session,
  blocked,
  issuing: busy,
  setIssuing: setBusy,
  failure,
  onCancel,
  onIssued,
  onSettled,
}: {
  client: AssistantClient;
  session: Session;
  /** While a revoke or disconnect runs: its outcome would take the place of a token shown once. */
  blocked: boolean;
  issuing: boolean;
  setIssuing: (issuing: boolean) => void;
  /** Why a revoke or disconnect still running as this opened failed. */
  failure: ReactNode;
  onCancel: () => void;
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
    <form onSubmit={submit}>
      <fieldset className="form-dialog-content" disabled={busy}>
        <div className="form-dialog-pair">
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
        </div>
        <AppChoices
          legend="Sources its decisions may name, to open them from Today"
          apps={apps}
          onChange={setApps}
        />
        <p className="metadata">
          cab shows the token once, with the setup commands.
        </p>
        {notice && (
          <Alert variant="destructive" role="alert">
            <p className="body">{notice}</p>
          </Alert>
        )}
        {failure}
      </fieldset>
      <footer>
        <Button
          type="button"
          variant="ghost"
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </Button>
        <Button type="submit" disabled={blocked || busy || !name.trim()}>
          Issue credential
        </Button>
      </footer>
    </form>
  );
}

/** A new credential's token and setup, shown this once; Done forgets them. */
function IssuedToken({ issued }: { issued: AssistantCredentialIssued }) {
  const setup = issued.setup;
  return (
    <>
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
    </>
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
