"use client";

// A bill left half-way is kept in this browser (localStorage), one per form and signed-in user, for
// seven days. Opening the form again offers it back; nothing is saved over it until that is answered.
// It stays on the device it was typed on: it never reaches the server or the books.
import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { History } from "lucide-react";
import { dateTime } from "@/lib/format";
import { btn } from "@/lib/styles";

const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const SAVE_AFTER_MS = 500;

// Who is signed in and which database, so drafts never cross users or test and real books.
const DraftOwnerContext = createContext<string | null>(null);

export function DraftOwner({ owner, children }: { owner: string; children: ReactNode }) {
  return <DraftOwnerContext.Provider value={owner}>{children}</DraftOwnerContext.Provider>;
}

type Stored<T> = { savedAt: number; data: T };

export type DraftOffer<T> = { savedAt: number; data: T };

// Storage is read once the page is in the browser; on the server there is none (undefined).
const noSubscribe = () => () => {};

// `enabled` is false for an edit of a saved bill. `empty` says the form has nothing on it yet:
// an empty form keeps no draft. `fits` says a found draft can be offered on this form at all.
export function useBillDraft<T>(form: string, data: T, o: { enabled: boolean; empty: boolean; fits?: (draft: T) => boolean }) {
  const owner = useContext(DraftOwnerContext);
  const key = o.enabled && owner ? `srj:draft:${owner}:${form}` : null;
  const raw = useSyncExternalStore(
    noSubscribe,
    () => (key ? window.localStorage.getItem(key) : null),
    () => undefined,
  );
  // The draft as it was when the form opened: later saves of this form are not offered back to it.
  const [found, setFound] = useState<Stored<T> | null | undefined>(undefined);
  if (found === undefined && raw !== undefined) setFound(parseDraft<T>(raw));
  // Continue or Start fresh has been chosen.
  const [answered, setAnswered] = useState(false);
  // The bill has been saved: nothing more is kept or offered.
  const [done, setDone] = useState(false);

  const fits = !found || !o.fits || o.fits(found.data);
  const offer: DraftOffer<T> | null = !done && !answered && found && fits ? found : null;
  // The form is kept once nothing is waiting to be answered. A draft that does not fit here
  // (another metal's day book head, say) is left alone, and this form is not kept over it.
  const keep = Boolean(key) && !done && found !== undefined && (answered || !found);

  const json = JSON.stringify(data);
  useEffect(() => {
    if (!key || !keep) return;
    const timer = window.setTimeout(() => {
      try {
        if (o.empty) window.localStorage.removeItem(key);
        else window.localStorage.setItem(key, JSON.stringify({ savedAt: Date.now(), data: JSON.parse(json) }));
      } catch {
        // Storage full or blocked: the bill can still be saved, only not kept half-way.
      }
    }, SAVE_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [key, keep, json, o.empty]);

  return {
    offer,
    // Taken up: the form fills itself from it, and is kept from here on.
    accept() {
      setAnswered(true);
    },
    // Turned down: the draft goes.
    discard() {
      if (key) window.localStorage.removeItem(key);
      setAnswered(true);
    },
    // The bill is saved: no draft is left behind, and none is written again.
    clear() {
      if (key) window.localStorage.removeItem(key);
      setDone(true);
    },
  };
}

function parseDraft<T>(raw: string | null): Stored<T> | null {
  if (!raw) return null;
  try {
    const stored = JSON.parse(raw) as Stored<T>;
    return stored && typeof stored.savedAt === "number" && Date.now() - stored.savedAt < KEEP_MS ? stored : null;
  } catch {
    return null; // A broken draft is as good as none.
  }
}

export function DraftBanner({ savedAt, summary, onContinue, onDiscard, note }: {
  savedAt: number;
  summary: string;
  onContinue?: () => void;
  onDiscard: () => void;
  note?: ReactNode;
}) {
  return (
    <div role="status" className="flex flex-col gap-3 rounded-lg border border-accent/40 bg-accent/5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex items-start gap-3">
        <History className="mt-0.5 h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
        <div className="text-sm">
          <p className="font-medium text-fg">Unfinished bill from {dateTime(new Date(savedAt))}</p>
          <p className="text-fg-3">{summary}</p>
          {note && <p className="mt-1 text-fg-2">{note}</p>}
        </div>
      </div>
      <div className="flex shrink-0 gap-2">
        {onContinue && <button type="button" onClick={onContinue} className={btn()}>Continue</button>}
        <button type="button" onClick={onDiscard} className={btn("secondary")}>Start fresh</button>
      </div>
    </div>
  );
}
