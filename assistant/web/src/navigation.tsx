import type { ReactNode } from "react";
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

/** How many questions wait. The roof sign says the same count in words. */
function WaitingBadge({ count }: { count: number }) {
  return count > 0 ? (
    <span className="nav-badge metadata" aria-hidden="true">
      {count}
    </span>
  ) : null;
}

/** A phone's main destinations, along the window's bottom; the header's menu holds every one. */
export function TabBar({
  pathname,
  view,
  inThread,
}: {
  pathname: string;
  view: TodayView | null;
  /** Whether a thread is open, which is within Threads. */
  inThread: boolean;
}) {
  const { questions } = useWaiting();
  const tabs = [
    ["/today", "Today", CalendarCheck, view === "today"],
    ["/tasks", "Tasks", SquareKanban, view === "tasks"],
    [
      "/threads",
      "Threads",
      MessagesSquare,
      pathname === "/threads" || inThread,
    ],
    ["/settings", "Settings", SettingsIcon, pathname === "/settings"],
  ] as const;
  return (
    <nav className="tab-bar" aria-label="Tabs">
      {tabs.map(([href, label, Icon, current]) => (
        <a
          key={href}
          href={href}
          aria-current={
            current
              ? href === "/threads" && inThread
                ? "true"
                : "page"
              : undefined
          }
        >
          <Icon aria-hidden="true" size={22} />
          {label}
          {href === "/today" && <WaitingBadge count={questions.length} />}
        </a>
      ))}
    </nav>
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
  children,
}: {
  pathname: string;
  /** The open view, or null on any other page. */
  view: TodayView | null;
  /** The repository the address keeps the view to. */
  repository: string | null;
  /** Sign out, the last row; the Mac app has it in its menu. */
  children: ReactNode;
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
            <WaitingBadge count={questions.length} />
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
        {children && <li>{children}</li>}
      </ul>
    </>
  );
}
