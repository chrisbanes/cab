import {
  type FormEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import {
  type AssistantRepository,
  type AssistantRepositoryUpdate,
  repositorySlotLimits,
  type Session,
} from "../../server/contracts.js";
import { ClientError } from "./api.js";
import type { AssistantClient } from "./assistant-api.js";
import { Button, ResourceStatus } from "./components.js";
import {
  repositoryLabel,
  repositoryRefusal,
  type ThreadListing,
  threadIdFrom,
  threadListNote,
} from "./repository-presentation.js";
import { useResource } from "./resource.js";
import { Alert } from "./ui/alert.js";

const defaults: AssistantRepositoryUpdate = {
  leadThread: "",
  slots: repositorySlotLimits.default,
  mergeWithoutAsking: false,
  t3Project: null,
  displayName: null,
};

/** Runs one request at a time and says why it was refused; a sign-in that ended is the app's to handle. */
function useRequest(action: "add" | "save" | "remove") {
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const run = async (request: () => Promise<unknown>) => {
    setBusy(true);
    setRefused(null);
    try {
      await request();
    } catch (error) {
      const { code, fieldPaths } =
        error instanceof ClientError
          ? error
          : { code: "unavailable", fieldPaths: [] };
      if (code !== "unauthenticated")
        setRefused(repositoryRefusal(action, code, fieldPaths));
    } finally {
      setBusy(false);
    }
  };
  return {
    busy,
    run,
    notice: refused && (
      <Alert variant="destructive" role="alert">
        <p className="body">{refused}</p>
      </Alert>
    ),
  };
}

/** The thread list's last option; parentheses never appear in a thread id. */
const pasteOption = "(paste)";

/** A repository's settings, as Add and each repository's own form take them. */
function RepositoryFields({
  name,
  settings,
  client,
  onChange,
}: {
  /** Its `owner/repo`, which it goes by with no display name. */
  name: string;
  settings: AssistantRepositoryUpdate;
  client: AssistantClient;
  onChange: (settings: AssistantRepositoryUpdate) => void;
}) {
  const id = useId();
  const [pasteChosen, setPasteChosen] = useState(false);
  const [listing, setListing] = useState<ThreadListing | null>(null);
  const listingRequest = useRef<AbortController | null>(null);
  const list = useCallback(
    async (folder: string) => {
      listingRequest.current?.abort();
      const request = new AbortController();
      listingRequest.current = request;
      setListing("loading");
      try {
        const listed = await client.readT3Threads(folder, request.signal);
        if (!request.signal.aborted) setListing(listed);
      } catch (error) {
        if (request.signal.aborted) return;
        const code = error instanceof ClientError ? error.code : "unavailable";
        setListing(
          code === "unauthenticated"
            ? null
            : code === "invalid-input"
              ? "invalid"
              : {
                  apiVersion: 1,
                  available: false,
                  reason: "unavailable",
                  threads: [],
                },
        );
      }
    },
    [client],
  );
  // A saved folder lists its threads as the form opens.
  const savedFolder = useRef(settings.t3Project);
  useEffect(() => {
    if (savedFolder.current) void list(savedFolder.current);
    return () => listingRequest.current?.abort();
  }, [list]);
  const folder = settings.t3Project?.trim() ?? "";
  const listFolder = () => {
    if (folder) void list(folder);
  };
  const note = threadListNote(listing);
  const threads =
    typeof listing === "object" && listing?.available
      ? listing.threads
      : undefined;
  const listed = threads?.length ? threads : undefined;
  // A lead not in the list, such as one saved earlier, is shown pasted.
  const pasting =
    pasteChosen ||
    (settings.leadThread !== "" &&
      !listed?.some(({ threadId }) => threadId === settings.leadThread));
  return (
    <>
      <label className="field body" htmlFor={`${id}-display-name`}>
        Display name
        <input
          id={`${id}-display-name`}
          data-slot="input"
          value={settings.displayName ?? ""}
          placeholder={name || "owner/repo"}
          maxLength={60}
          autoComplete="off"
          onChange={(event) =>
            onChange({ ...settings, displayName: event.target.value || null })
          }
        />
      </label>
      <label className="field body" htmlFor={`${id}-project`}>
        T3 project folder
        <input
          id={`${id}-project`}
          data-slot="input"
          value={settings.t3Project ?? ""}
          placeholder="/path/to/checkout"
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          onChange={(event) =>
            onChange({ ...settings, t3Project: event.target.value || null })
          }
          onKeyDown={(event) => {
            // Enter lists the folder's threads rather than submitting the form.
            if (event.key === "Enter") {
              event.preventDefault();
              listFolder();
            }
          }}
        />
      </label>
      <div className="repository-project-list">
        <Button
          type="button"
          variant="secondary"
          disabled={!folder || listing === "loading"}
          onClick={listFolder}
        >
          List threads
        </Button>
        {note && (
          <p className="body muted" role="status">
            {note}
          </p>
        )}
      </div>
      {listed && (
        <label className="field body" htmlFor={`${id}-lead-list`}>
          Lead's T3 thread
          <select
            id={`${id}-lead-list`}
            data-slot="native-select"
            value={pasting ? pasteOption : settings.leadThread}
            onChange={(event) => {
              const chosen = event.target.value;
              setPasteChosen(chosen === pasteOption);
              if (chosen !== pasteOption)
                onChange({ ...settings, leadThread: chosen });
            }}
            required
          >
            <option value="" disabled>
              Choose a thread
            </option>
            {listed.map(({ threadId, title }) => (
              <option key={threadId} value={threadId}>
                {title}
              </option>
            ))}
            <option value={pasteOption}>Paste a thread ID or link</option>
          </select>
        </label>
      )}
      {/* Kept mounted when the list arrives, so typing in it is never interrupted. */}
      {(!listed || pasting) && (
        <label className="field body" htmlFor={`${id}-lead`}>
          {listed ? "Thread ID or link" : "Lead's T3 thread"}
          <input
            id={`${id}-lead`}
            data-slot="input"
            value={settings.leadThread}
            placeholder="Thread ID or T3 Code link"
            autoComplete="off"
            onChange={(event) => {
              // Typed here, it stays here until a thread is chosen from the list.
              setPasteChosen(true);
              onChange({ ...settings, leadThread: event.target.value });
            }}
            required
          />
        </label>
      )}
      <label className="field body" htmlFor={`${id}-slots`}>
        Slots
        <input
          id={`${id}-slots`}
          data-slot="input"
          type="number"
          min={repositorySlotLimits.min}
          max={repositorySlotLimits.max}
          // An emptied field is not a number; the browser refuses to submit it.
          value={Number.isNaN(settings.slots) ? "" : settings.slots}
          onChange={(event) =>
            onChange({ ...settings, slots: event.target.valueAsNumber })
          }
          required
        />
      </label>
      <label className="body repository-merge">
        <input
          type="checkbox"
          checked={settings.mergeWithoutAsking}
          onChange={(event) =>
            onChange({ ...settings, mergeWithoutAsking: event.target.checked })
          }
        />{" "}
        Merge without asking
      </label>
    </>
  );
}

const sent = (settings: AssistantRepositoryUpdate) => ({
  ...settings,
  leadThread: threadIdFrom(settings.leadThread),
  t3Project: settings.t3Project?.trim() || null,
  displayName: settings.displayName?.trim() || null,
});

/** Settings › Repositories: the repositories whose agents keep their tasks in cab. */
export function RepositorySettings({
  client,
  session,
}: {
  client: AssistantClient;
  session: Session;
}) {
  const loader = useCallback(
    (signal: AbortSignal) => client.readRepositories(signal),
    [client],
  );
  const { state, refresh } = useResource(
    `${session.csrfToken}:repositories`,
    loader,
  );
  const [name, setName] = useState("");
  const [settings, setSettings] = useState(defaults);
  const [removed, setRemoved] = useState<string | null>(null);
  // Starts Add's fields again once a repository is added, the thread list's choice too.
  const [addKey, setAddKey] = useState(0);
  const adding = useRequest("add");
  const nameId = useId();
  const add = (event: FormEvent) => {
    event.preventDefault();
    void adding.run(async () => {
      try {
        await client.addRepository(
          { ...sent(settings), name: name.trim() },
          session.csrfToken,
        );
        setName("");
        setSettings(defaults);
        setAddKey((key) => key + 1);
        setRemoved(null);
      } finally {
        // After any outcome: one whose response was lost may still have added it.
        await refresh();
      }
    });
  };
  const listed = state.data?.repositories;
  return (
    <section
      className="settings-section"
      aria-labelledby="repositories-heading"
    >
      <h2 id="repositories-heading" className="section-heading">
        Repositories
      </h2>
      <p className="body muted">
        Agents keep these repositories' tasks in cab, and Today lists them.
        Slots are how many tasks the lead may have under way at once. Merge
        without asking lets it merge once review and checks have passed.
      </p>
      {(!listed || state.error) && (
        <ResourceStatus
          state={state}
          retry={() => void refresh()}
          label="Repositories"
        />
      )}
      {listed?.length === 0 && (
        <p className="body muted">No repositories yet.</p>
      )}
      {removed && (
        <p className="body" role="status">
          {removed} removed. Add it again to bring its tasks back.
        </p>
      )}
      {listed && listed.length > 0 && (
        <ul
          className="thread-rows settings-credentials"
          aria-label="Repositories"
        >
          {listed.map((repository) => (
            <RepositoryItem
              // A saved change starts the form again from what was saved.
              key={`${repository.id}:${repository.updatedAt}`}
              repository={repository}
              client={client}
              session={session}
              refresh={refresh}
              onRemoved={() => setRemoved(repositoryLabel(repository))}
            />
          ))}
        </ul>
      )}
      <form
        className="settings-form"
        aria-label="Add a repository"
        onSubmit={add}
      >
        <h3>Add a repository</h3>
        <fieldset className="settings-fields" disabled={adding.busy}>
          <label className="field body" htmlFor={nameId}>
            GitHub repository
            <input
              id={nameId}
              data-slot="input"
              value={name}
              placeholder="owner/repo"
              autoCapitalize="none"
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setName(event.target.value)}
              required
            />
          </label>
          <RepositoryFields
            key={addKey}
            name={name.trim()}
            settings={settings}
            client={client}
            onChange={setSettings}
          />
        </fieldset>
        {adding.notice}
        <div className="decision-actions">
          <Button type="submit" disabled={adding.busy}>
            Add repository
          </Button>
        </div>
      </form>
    </section>
  );
}

function RepositoryItem({
  repository,
  client,
  session,
  refresh,
  onRemoved,
}: {
  repository: AssistantRepository;
  client: AssistantClient;
  session: Session;
  refresh: () => Promise<void>;
  onRemoved: () => void;
}) {
  const saved = {
    leadThread: repository.leadThread,
    slots: repository.slots,
    mergeWithoutAsking: repository.mergeWithoutAsking,
    t3Project: repository.t3Project,
    displayName: repository.displayName,
  };
  const [settings, setSettings] = useState<AssistantRepositoryUpdate>(saved);
  const saving = useRequest("save");
  const removing = useRequest("remove");
  const busy = saving.busy || removing.busy;
  const label = repositoryLabel(repository);
  const changed = JSON.stringify(settings) !== JSON.stringify(saved);
  return (
    <li className="settings-credential">
      <form
        className="settings-form"
        aria-label={label}
        onSubmit={(event) => {
          event.preventDefault();
          void saving.run(async () => {
            try {
              await client.updateRepository(
                repository.id,
                sent(settings),
                session.csrfToken,
              );
            } finally {
              // After any outcome, as for Add.
              await refresh();
            }
          });
        }}
      >
        <h3>{label}</h3>
        {repository.displayName && (
          <p className="metadata muted">{repository.name}</p>
        )}
        <fieldset className="settings-fields" disabled={busy}>
          <RepositoryFields
            name={repository.name}
            settings={settings}
            client={client}
            onChange={setSettings}
          />
        </fieldset>
        {saving.notice}
        {removing.notice}
        <div className="decision-actions">
          {changed && (
            <Button type="submit" disabled={busy} aria-label={`Save ${label}`}>
              Save changes
            </Button>
          )}
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            aria-label={`Remove ${label}`}
            onClick={() =>
              void removing.run(async () => {
                try {
                  await client.removeRepository(
                    repository.id,
                    session.csrfToken,
                  );
                  onRemoved();
                } finally {
                  await refresh();
                }
              })
            }
          >
            Remove
          </Button>
        </div>
      </form>
    </li>
  );
}
