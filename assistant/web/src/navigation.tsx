import {
  CalendarCheck,
  Folder,
  type LucideIcon,
  MessageSquarePlus,
  MessagesSquare,
  Repeat,
  Settings as SettingsIcon,
  SquareKanban,
} from "lucide-react";
import {
  repositoryLabel,
  type TodayView,
  viewAddress,
} from "./repository-presentation.js";
import { useWaiting } from "./today.js";

function NavLink({
  href,
  label,
  Icon,
  current,
}: {
  href: string;
  label: string;
  Icon: LucideIcon;
  current: boolean;
}) {
  return (
    <a
      className="nav-link"
      href={href}
      aria-current={current ? "page" : undefined}
    >
      <Icon aria-hidden="true" size={16} />
      {label}
    </a>
  );
}

/**
 * The app's destinations, then the repositories, each keeping Today or Tasks, whichever is open,
 * to its own items; from any other page it opens Today.
 */
export function Navigation({
  pathname,
  view,
  repository,
}: {
  pathname: string;
  /** The open view, or null on any other page. */
  view: TodayView | null;
  /** The repository the address keeps the view to. */
  repository: string | null;
}) {
  const { questions, repositories } = useWaiting();
  const chosen =
    view !== null && repositories.some(({ name }) => name === repository);
  return (
    <>
      <div className="shell-lists">
        <ul>
          <li>
            <NavLink
              href="/today"
              label="Today"
              Icon={CalendarCheck}
              current={view === "today"}
            />
            {/* The roof sign says the same count in words. */}
            {questions.length > 0 && (
              <span className="nav-badge metadata" aria-hidden="true">
                {questions.length}
              </span>
            )}
          </li>
          <li>
            <NavLink
              href="/tasks"
              label="Tasks"
              Icon={SquareKanban}
              current={view === "tasks"}
            />
          </li>
          <li>
            <NavLink
              href="/threads"
              label="Threads"
              Icon={MessagesSquare}
              current={pathname === "/threads"}
            />
          </li>
          <li>
            <NavLink
              href="/automations"
              label="Automations"
              Icon={Repeat}
              current={pathname === "/automations"}
            />
          </li>
        </ul>
        {repositories.length > 0 && (
          <>
            <p className="shell-repositories metadata">
              <span id="shell-repositories">Repositories</span>
              {chosen && view && (
                <a href={viewAddress(view, null, null)}>Show all</a>
              )}
            </p>
            <ul aria-labelledby="shell-repositories">
              {repositories.map((one) => {
                const waiting = questions.filter(
                  (q) => q.repositoryTask?.repository === one.name,
                ).length;
                return (
                  <li key={one.id}>
                    <a
                      className="nav-link"
                      href={viewAddress(view ?? "today", null, one.name)}
                      aria-current={
                        (chosen && one.name === repository) || undefined
                      }
                    >
                      <Folder aria-hidden="true" size={16} />
                      <span
                        className="nav-repository"
                        title={repositoryLabel(one)}
                      >
                        {repositoryLabel(one)}
                      </span>
                      {waiting > 0 && (
                        <span className="nav-count metadata">
                          {waiting}
                          <span className="sr-only"> waiting</span>
                        </span>
                      )}
                    </a>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>
      <ul>
        <li>
          <NavLink
            href="/threads/new"
            label="New thread"
            Icon={MessageSquarePlus}
            current={pathname === "/threads/new"}
          />
        </li>
        <li>
          <NavLink
            href="/settings"
            label="Settings"
            Icon={SettingsIcon}
            current={pathname === "/settings"}
          />
        </li>
      </ul>
    </>
  );
}
