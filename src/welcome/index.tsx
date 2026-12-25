import { createRoot } from "react-dom/client";
import { useState } from "react";
import { openShortcutSettings } from "../browser";
import { useMountEffect } from "../hooks/useMountEffect";
import "./welcome.css";

const COMMANDS = [
  { name: "open-palette", label: "Search tabs and the web" },
  { name: "open-tab-switcher", label: "Switch tabs by thumbnail" },
  { name: "open-bookmarks", label: "Search bookmarks" },
  { name: "pin-tab", label: "Pin the selected tab" },
];

/** Shown once after installing, with the shortcuts Chrome really assigned. */
function Welcome() {
  const [shortcuts, setShortcuts] = useState<Record<string, string>>();
  useMountEffect(() => {
    const read = () => void chrome.commands.getAll().then((commands) =>
      setShortcuts(Object.fromEntries(commands.map((command) => [command.name ?? "", command.shortcut ?? ""]))));
    read();
    // Coming back from Chrome's shortcut page shows the new keys.
    window.addEventListener("focus", read);
    document.addEventListener("visibilitychange", read);
    return () => {
      window.removeEventListener("focus", read);
      document.removeEventListener("visibilitychange", read);
    };
  });
  if (!shortcuts) return null;
  const unset = COMMANDS.filter(({ name }) => !shortcuts[name]);

  return (
    <main>
      <h1>Jump is ready</h1>
      <p>Refresh tabs that were already open, so their sites cannot see what you type in Jump.</p>
      <dl>
        {COMMANDS.map(({ name, label }) => (
          <div key={name}>
            <dt>{label}</dt>
            <dd>{shortcuts[name] ? <kbd>{shortcuts[name]}</kbd> : <span className="unset">Not set</span>}</dd>
          </div>
        ))}
      </dl>
      {unset.length > 0 && (
        <p className="warning" role="alert">
          Chrome left {unset.length === 1 ? "one shortcut" : `${unset.length} shortcuts`} unset because the keys are already in use. Choose your own to use {unset.length === 1 ? "it" : "them"}.
        </p>
      )}
      <button type="button" className={unset.length > 0 ? "is-primary" : ""} onClick={() => void openShortcutSettings()}>
        {unset.length > 0 ? "Set shortcuts" : "Change shortcuts"}
      </button>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Welcome />);
