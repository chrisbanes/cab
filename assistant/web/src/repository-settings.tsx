import { Plus } from "lucide-react";
import {
  type FormEvent,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import {
  type AssistantRepository,
  type AssistantRepositoryUpdate,
  type AssistantT3ThreadList,
  repositorySlotLimits,
  type Session,
} from "../../server/contracts.js";
import { ClientError } from "./api.js";
import type { AssistantClient } from "./assistant-api.js";
import { Button, FormDialog, ResourceStatus } from "./components.js";
import {
  repositoryDetail,
  repositoryLabel,
  repositoryRefusal,
  type ThreadListing,
  threadIdFrom,
  threadListNote,
} from "./repository-presentation.js";
import { useResource } from "./resource.js";
import { Alert } from "./ui/alert.js";

type Lead = Pick<
  AssistantRepositoryUpdate,
  "leadThread" | "t3Project" | "displayName"
>;
const noLead: Lead = { leadThread: "", t3Project: null, displayName: null };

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
    /** Says why without a request, for what the page itself can refuse. */
    refuse: (code: string, fieldPaths: string[]) =>
      setRefused(repositoryRefusal(action, code, fieldPaths)),
    notice: refused && (
      <Alert variant="destructive" role="alert">
        <p className="body">{refused}</p>
      </Alert>
    ),
  };
}

/** The thread list's last option; parentheses never appear in a thread id. */
const pasteOption = "(paste)";

/** What a repository goes by and the T3 thread that leads it, as Add and its own dialog take them. */
function LeadFields({
  name,
  settings,
  client,
  onChange,
}: {
  /** Its `owner/repo`, which it goes by with no display name. */
  name: string;
  settings: Lead;
  client: AssistantClient;
  onChange: (settings: Lead) => void;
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
      <div className="field body">
        <label htmlFor={`${id}-project`}>T3 project folder</label>
        <div className="repository-folder">
          <input
            id={`${id}-project`}
            data-slot="input"
            value={settings.t3Project ?? ""}
            placeholder="/path/to/checkout"
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
            aria-describedby={`${id}-project-hint`}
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
          <Button
            type="button"
            variant="secondary"
            disabled={!folder || listing === "loading"}
            onClick={listFolder}
          >
            List threads
          </Button>
        </div>
        <p id={`${id}-project-hint`} className="metadata muted" role="status">
          {note ??
            "cab lists the folder's T3 threads so you can pick the lead."}
        </p>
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
    </>
  );
}

const sent = (lead: Lead) => ({
  leadThread: threadIdFrom(lead.leadThread),
  t3Project: lead.t3Project?.trim() || null,
  displayName: lead.displayName?.trim() || null,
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
  const [adding, setAdding] = useState(false);
  const [removed, setRemoved] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const listed = state.data?.repositories;
  return (
    <section
      className="settings-section"
      aria-labelledby="repositories-heading"
    >
      <header>
        <h2
          id="repositories-heading"
          ref={heading}
          tabIndex={-1}
          className="section-heading"
        >
          Repositories
        </h2>
        <p className="metadata muted">
          Agents keep these repositories' tasks in cab, and Tasks lists them.
          Slots are how many tasks the lead may have under way at once. Merge
          without asking lets it merge once review and checks have passed. Both
          save as you change them.
        </p>
      </header>
      <div className="settings-content">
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
          <ul className="settings-card" aria-label="Repositories">
            {listed.map((repository) => (
              <RepositoryRow
                key={repository.id}
                repository={repository}
                client={client}
                session={session}
                refresh={refresh}
                heading={heading}
                onRemoved={() => setRemoved(repositoryLabel(repository))}
              />
            ))}
          </ul>
        )}
        <div className="decision-actions">
          <Button
            ref={addButton}
            type="button"
            variant="secondary"
            onClick={() => setAdding(true)}
          >
            <Plus aria-hidden="true" />
            Add repository
          </Button>
        </div>
      </div>
      {adding && (
        <AddRepository
          client={client}
          session={session}
          refresh={refresh}
          returnTo={addButton}
          heading={heading}
          onAdded={() => setRemoved(null)}
          onClose={() => setAdding(false)}
        />
      )}
    </section>
  );
}

function AddRepository({
  client,
  session,
  refresh,
  returnTo,
  heading,
  onAdded,
  onClose,
}: {
  client: AssistantClient;
  session: Session;
  refresh: () => Promise<void>;
  returnTo: RefObject<HTMLElement | null>;
  heading: RefObject<HTMLElement | null>;
  onAdded: () => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [lead, setLead] = useState(noLead);
  const [slots, setSlots] = useState(String(repositorySlotLimits.default));
  const [mergeWithoutAsking, setMerge] = useState(false);
  const { busy, run, notice } = useRequest("add");
  const id = useId();
  const add = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      try {
        await client.addRepository(
          {
            ...sent(lead),
            name: name.trim(),
            slots: Number(slots),
            mergeWithoutAsking,
          },
          session.csrfToken,
        );
        onAdded();
        onClose();
      } finally {
        // After any outcome: one whose response was lost may still have added it.
        await refresh();
      }
    });
  };
  return (
    <FormDialog
      title="Add a repository"
      locked={busy}
      returnTo={returnTo}
      fallback={heading}
      onClose={onClose}
    >
      <form onSubmit={add}>
        <fieldset className="form-dialog-content" disabled={busy}>
          <label className="field body" htmlFor={`${id}-name`}>
            GitHub repository
            <input
              id={`${id}-name`}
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
          <LeadFields
            name={name.trim()}
            settings={lead}
            client={client}
            onChange={setLead}
          />
          <div className="form-dialog-pair">
            <label className="field body" htmlFor={`${id}-slots`}>
              Slots
              <input
                id={`${id}-slots`}
                data-slot="input"
                type="number"
                min={repositorySlotLimits.min}
                max={repositorySlotLimits.max}
                value={slots}
                onChange={(event) => setSlots(event.target.value)}
                required
              />
            </label>
            <label className="settings-check body">
              <input
                type="checkbox"
                checked={mergeWithoutAsking}
                onChange={(event) => setMerge(event.target.checked)}
              />
              Merge without asking
            </label>
          </div>
          {notice}
        </fieldset>
        <footer>
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            Add repository
          </Button>
        </footer>
      </form>
    </FormDialog>
  );
}

/** One repository: its slots and merging saved as they change, and its lead behind Edit. */
function RepositoryRow({
  repository: listed,
  client,
  session,
  refresh,
  heading,
  onRemoved,
}: {
  repository: AssistantRepository;
  client: AssistantClient;
  session: Session;
  refresh: () => Promise<void>;
  heading: RefObject<HTMLElement | null>;
  onRemoved: () => void;
}) {
  // What a save answered with, until the list has caught up.
  const [answered, setAnswered] = useState(listed);
  const repository = answered.updatedAt > listed.updatedAt ? answered : listed;
  const saves = useRef<Promise<unknown>>(Promise.resolve());
  /**
   * Saves one after another, each from what cab holds then: it sends every setting, so from an
   * older copy it would undo a save that overlapped it or whose answer was lost.
   */
  const save = (change: Partial<AssistantRepositoryUpdate>) => {
    const saved = saves.current.then(async () => {
      try {
        const { repositories } = await client.readRepositories();
        const {
          leadThread,
          slots,
          mergeWithoutAsking,
          t3Project,
          displayName,
        } = repositories.find(({ id }) => id === listed.id) ?? repository;
        const { repository: next } = await client.updateRepository(
          listed.id,
          {
            leadThread,
            slots,
            mergeWithoutAsking,
            t3Project,
            displayName,
            ...change,
          },
          session.csrfToken,
        );
        setAnswered(next);
      } finally {
        // After any outcome, as for Add.
        await refresh();
      }
    });
    saves.current = saved.catch(() => undefined);
    return saved;
  };
  // One each, so saving one keeps why the other was refused.
  const slotsSave = useRequest("save");
  const mergeSave = useRequest("save");
  // What is typed or being saved; otherwise the controls show what is saved.
  const [slots, setSlots] = useState<string | null>(null);
  const [merge, setMerge] = useState<boolean | null>(null);
  const slotsInput = useRef<HTMLInputElement>(null);
  const saveSlots = () => {
    const input = slotsInput.current;
    if (!input) return;
    const typed = input.value;
    if (!input.checkValidity())
      return slotsSave.refuse("invalid-input", ["slots"]);
    setSlots(typed);
    void slotsSave
      .run(() => save({ slots: Number(typed) }))
      // Anything typed since stays.
      .then(() => setSlots((now) => (now === typed ? null : now)));
  };
  // The browser's own change event: a stepper press, Enter or leaving the field, not each key.
  const onSlots = useRef(saveSlots);
  useEffect(() => {
    onSlots.current = saveSlots;
  });
  useEffect(() => {
    const input = slotsInput.current;
    const changed = () => onSlots.current();
    input?.addEventListener("change", changed);
    return () => input?.removeEventListener("change", changed);
  }, []);

  const [threads, setThreads] = useState<
    AssistantT3ThreadList["threads"] | null
  >(null);
  const { t3Project } = repository;
  useEffect(() => {
    if (!t3Project) return setThreads([]);
    const request = new AbortController();
    setThreads(null);
    client.readT3Threads(t3Project, request.signal).then(
      (list) => !request.signal.aborted && setThreads(list.threads),
      // The lead then goes by its id.
      () => !request.signal.aborted && setThreads([]),
    );
    return () => request.abort();
  }, [client, t3Project]);

  const [editing, setEditing] = useState(false);
  const edit = useRef<HTMLButtonElement>(null);
  const label = repositoryLabel(repository);
  return (
    <li className="settings-item">
      <div className="settings-row">
        <div className="settings-row-main">
          <div className="settings-row-title">
            <h3>{label}</h3>
            {repository.displayName && (
              <span className="metadata muted">{repository.name}</span>
            )}
          </div>
          <p className="metadata">{repositoryDetail(repository, threads)}</p>
        </div>
        <div className="settings-row-controls">
          <label className="settings-check metadata">
            Slots
            <input
              ref={slotsInput}
              data-slot="input"
              type="number"
              aria-label={`Slots for ${label}`}
              min={repositorySlotLimits.min}
              max={repositorySlotLimits.max}
              value={slots ?? repository.slots}
              onChange={(event) => setSlots(event.target.value)}
              required
            />
          </label>
          <label className="settings-check body">
            Merge without asking
            <input
              type="checkbox"
              // biome-ignore lint/a11y/useAriaPropsForRole: a native checkbox reports its own checked state.
              role="switch"
              aria-label={`Merge without asking for ${label}`}
              checked={merge ?? repository.mergeWithoutAsking}
              onChange={(event) => {
                const checked = event.target.checked;
                setMerge(checked);
                void mergeSave
                  .run(() => save({ mergeWithoutAsking: checked }))
                  .then(() =>
                    setMerge((now) => (now === checked ? null : now)),
                  );
              }}
            />
          </label>
        </div>
        <Button
          ref={edit}
          type="button"
          variant="secondary"
          aria-label={`Edit ${label}`}
          onClick={() => setEditing(true)}
        >
          Edit
        </Button>
      </div>
      {slotsSave.notice}
      {mergeSave.notice}
      {editing && (
        <EditLead
          repository={repository}
          client={client}
          returnTo={edit}
          heading={heading}
          onSave={(lead) => save(sent(lead))}
          onRemove={async () => {
            // A save still under way would otherwise land on it once it is added again.
            await saves.current;
            try {
              await client.removeRepository(listed.id, session.csrfToken);
              onRemoved();
            } finally {
              await refresh();
            }
          }}
          onClose={() => setEditing(false)}
        />
      )}
    </li>
  );
}

function EditLead({
  repository,
  client,
  returnTo,
  heading,
  onSave,
  onRemove,
  onClose,
}: {
  repository: AssistantRepository;
  client: AssistantClient;
  returnTo: RefObject<HTMLElement | null>;
  heading: RefObject<HTMLElement | null>;
  onSave: (lead: Lead) => Promise<void>;
  onRemove: () => Promise<void>;
  onClose: () => void;
}) {
  const { leadThread, t3Project, displayName } = repository;
  const [lead, setLead] = useState<Lead>({
    leadThread,
    t3Project,
    displayName,
  });
  const saving = useRequest("save");
  const removing = useRequest("remove");
  const busy = saving.busy || removing.busy;
  return (
    <FormDialog
      title={`${repositoryLabel(repository)}'s lead`}
      detail={repository.displayName ? repository.name : undefined}
      locked={busy}
      returnTo={returnTo}
      fallback={heading}
      onClose={onClose}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void saving.run(async () => {
            await onSave(lead);
            onClose();
          });
        }}
      >
        <fieldset className="form-dialog-content" disabled={busy}>
          <LeadFields
            name={repository.name}
            settings={lead}
            client={client}
            onChange={setLead}
          />
          {saving.notice}
          {removing.notice}
        </fieldset>
        <footer>
          <Button
            type="button"
            variant="destructive"
            className="form-dialog-apart"
            disabled={busy}
            onClick={() => void removing.run(onRemove)}
          >
            Remove repository
          </Button>
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            Save
          </Button>
        </footer>
      </form>
    </FormDialog>
  );
}
