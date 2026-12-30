import { useEffect, useState } from "react";
import { Button, StatusBadge } from "./components.js";
import {
  type MacSettingChange,
  type MacSettings,
  onMac,
  tellMac,
} from "./mac-app.js";

const send = (change: MacSettingChange) => tellMac({ type: "setting", change });

/** Why the app can't show alerts; null when it can. */
const alertsNotes: Record<MacSettings["notifications"], string | null> = {
  allowed: null,
  denied:
    "Notifications for cab are off, or show no alerts, in System Settings.",
  undecided: "Alerts can't be shown until you allow notifications.",
};

/** The Mac app's own settings, which it keeps and changes; left out until the app says them. */
export function ThisMac() {
  const [settings, setSettings] = useState<MacSettings | null>(null);
  useEffect(() => {
    const stop = onMac((message) => {
      if (message.type === "settings") setSettings(message);
    });
    send("read");
    return () => {
      stop();
      send("stopRecording");
    };
  }, []);
  if (!settings) return null;
  const { shortcut, standardShortcut, recording, login } = settings;
  const alertsNote = alertsNotes[settings.notifications];
  return (
    <section className="settings-section" aria-labelledby="this-mac-heading">
      <header>
        <h2 id="this-mac-heading" className="section-heading">
          This Mac
        </h2>
        <p className="metadata muted">
          How the Mac app opens and alerts you here.
        </p>
      </header>
      <div className="settings-content">
        <div className="settings-card">
          <div className="settings-item">
            <div className="settings-row">
              <div className="settings-row-main" role="status">
                <h3>Questions shortcut</h3>
                {recording ? (
                  <p className="metadata">
                    Use ⌘, ⌥ or ⌃ with a key, or a function key. Esc cancels.
                  </p>
                ) : settings.available ? (
                  <p className="metadata">
                    Opens the questions popover from any app.
                  </p>
                ) : (
                  <p className="metadata settings-problem">
                    {shortcut} isn't available. Another app may use it; choose
                    another shortcut.
                  </p>
                )}
              </div>
              <div className="settings-row-controls">
                {shortcut !== standardShortcut && (
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => send("useStandardShortcut")}
                  >
                    Use {standardShortcut}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="secondary"
                  aria-label={
                    recording ? "Type a shortcut" : `Change ${shortcut}`
                  }
                  onClick={() =>
                    send(recording ? "stopRecording" : "recordShortcut")
                  }
                >
                  {recording ? "Type a shortcut…" : shortcut}
                </Button>
              </div>
            </div>
          </div>
          <div className="settings-item">
            <div className="settings-row">
              <div className="settings-row-main">
                <div className="settings-row-title">
                  <h3>Alerts</h3>
                  <span role="status">
                    <StatusBadge tone={alertsNote ? "idle" : "success"}>
                      {alertsNote ? "Off" : "On"}
                    </StatusBadge>
                  </span>
                </div>
                <p className="metadata">
                  {alertsNote ??
                    "For a question at risk, only while cab is open and signed in."}
                </p>
              </div>
              {settings.notifications === "undecided" ? (
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => send("allowNotifications")}
                >
                  Allow notifications
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="secondary"
                  aria-label="Open System Settings for notifications"
                  onClick={() => send("openNotificationSettings")}
                >
                  Open System Settings
                </Button>
              )}
            </div>
          </div>
          <div className="settings-item">
            <div className="settings-row">
              <div className="settings-row-main">
                <h3 id="open-at-login">Open at login</h3>
                {login === "needsApproval" ? (
                  <p className="metadata settings-problem" role="status">
                    cab won't open at login until you allow it in System
                    Settings.
                  </p>
                ) : (
                  settings.loginProblem && (
                    <p className="metadata settings-problem" role="alert">
                      Couldn't change opening at login. {settings.loginProblem}
                    </p>
                  )
                )}
              </div>
              <div className="settings-row-controls">
                {login === "needsApproval" && (
                  <Button
                    type="button"
                    variant="secondary"
                    aria-label="Open System Settings for login items"
                    onClick={() => send("openLoginSettings")}
                  >
                    Open System Settings
                  </Button>
                )}
                <input
                  type="checkbox"
                  // biome-ignore lint/a11y/useAriaPropsForRole: a native checkbox reports its own checked state.
                  role="switch"
                  aria-labelledby="open-at-login"
                  checked={login !== "off"}
                  onChange={(event) =>
                    send(
                      event.target.checked ? "openAtLogin" : "dontOpenAtLogin",
                    )
                  }
                />
              </div>
            </div>
          </div>
          <div className="settings-item">
            <div className="settings-row">
              <div className="settings-row-main">
                <h3>Service address</h3>
                <p className="metadata">{window.location.origin}</p>
              </div>
              <Button
                type="button"
                variant="secondary"
                aria-label="Change service address"
                onClick={() => send("changeAddress")}
              >
                Change
              </Button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
