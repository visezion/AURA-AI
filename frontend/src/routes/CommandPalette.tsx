import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Dialog } from "../components/Dialog";
import type { NavEntry } from "./nav";

/** "Jump to" palette: filters the same data-driven navigation list the sidebar uses. Navigation only, no API calls. */
export function CommandPalette({ open, entries, onClose, initialQuery = "" }: { open: boolean; entries: NavEntry[]; onClose: () => void; initialQuery?: string }) {
  const [query, setQuery] = useState(initialQuery);
  useEffect(() => { if (open) setQuery(initialQuery); }, [open, initialQuery]);
  const navigate = useNavigate();
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? entries.filter((e) => e.label.toLowerCase().includes(q)) : entries;
  }, [entries, query]);
  const close = () => { setQuery(""); onClose(); };
  return (
    <Dialog open={open} title="Jump to" onClose={close}>
      <form className="form" onSubmit={(e) => { e.preventDefault(); if (matches[0]) { navigate(matches[0].path); close(); } }} role="search">
        <div className="field">
          <label htmlFor="jump-q" className="sr-only">Search pages</label>
          <input id="jump-q" type="search" placeholder="Search pages" autoComplete="off" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        <ul className="plain" aria-label="Pages">
          {matches.map((m) => {
            const Icon = m.icon;
            return (
              <li key={m.key}>
                <Link className="chip-link" to={m.path} onClick={close}><Icon size={16} aria-hidden="true" />{m.label}{!m.available && <span className="soon">soon</span>}</Link>
              </li>
            );
          })}
          {matches.length === 0 && <li className="muted">No matching pages.</li>}
        </ul>
      </form>
    </Dialog>
  );
}
