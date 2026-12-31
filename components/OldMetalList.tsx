"use client";

import { startTransition, useActionState, useState } from "react";
import Link from "next/link";
import { meltOldMetal, weighOldMetal } from "@/app/actions/oldgold";
import { Segmented } from "@/components/controls";
import { Card, DataTable, DateField, Grams, linkClass, Percent, SelectField, StatusBadge } from "@/components/ui";
import { dateOnly, grams, inr } from "@/lib/format";
import type { FormState } from "@/lib/form";
import type { OldMetal } from "@/lib/old-metal";
import { btn } from "@/lib/styles";

type Row = {
  id: string;
  date: string | null;
  customer: string;
  metal: string | null;
  weight: number;
  melting: number;
  amt: number;
  owed: number;
  source: string;
  status: string | null;
};
type Out = { id: string; date: string; metal: string; book: number; melted: number; short: number; langdi: number | null; reason: string | null; by: string };
type Pool = { metal: OldMetal; weight: number; melting: number };

const round = (value: number) => Math.round(value * 1000) / 1000;
const difference = (short: number) => short === 0
  ? <span className="text-ok">matches</span>
  : <span className={short > 0 ? "text-bad" : "text-ok"}>{grams(Math.abs(short))} {short > 0 ? "short" : "over"}</span>;

// Submitted by hand so it can ask first, and so a refused entry does not clear what was typed.
function AskForm({ action, question, submitLabel, onDone, children }: {
  action: (prev: FormState, formData: FormData) => Promise<FormState>;
  question: () => string;
  submitLabel: string;
  onDone: () => void;
  children: React.ReactNode;
}) {
  const [state, formAction, pending] = useActionState(async (prev: FormState, data: FormData) => {
    const result = await action(prev, data);
    if (result?.success) onDone();
    return result;
  }, undefined);

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        if (window.confirm(question())) startTransition(() => formAction(data));
      }}
      className="space-y-4"
    >
      {children}
      {state?.error && <p role="alert" className="text-sm text-bad">{state.error}</p>}
      {state?.success && <p role="status" className="text-sm text-ok">{state.success}</p>}
      <button type="submit" disabled={pending} className={btn("primary")}>{pending ? "Saving..." : submitLabel}</button>
    </form>
  );
}

function MetalForms({ pool }: { pool: Pool }) {
  const [melting, setMelting] = useState("");
  const [everything, setEverything] = useState(false);
  const [langdi, setLangdi] = useState("");
  const [purity, setPurity] = useState("");
  const [scale, setScale] = useState("");
  const [reason, setReason] = useState("check");
  const cleaning = reason === "cleaning";
  const name = pool.metal.toLowerCase();
  const left = round(pool.weight - Number(melting));
  const loss = round(Number(melting) - Number(langdi));
  const lossText = loss >= 0 ? `${grams(loss)} lost in melting` : `${grams(-loss)} more than was put in`;

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
      <Card title={`Melt old ${name}`} hint="Becomes langdi. This cannot be undone.">
        <AskForm
          action={meltOldMetal}
          submitLabel="Melt"
          question={() => `Melt ${melting} g of old ${name} into ${langdi} g of langdi (${lossText})${everything ? ", with nothing left over" : ""}?${everything && left !== 0 ? ` ${Math.abs(left)} g will be recorded as ${left > 0 ? "short" : "over"}.` : ""}`}
          onDone={() => { setMelting(""); setLangdi(""); setEverything(false); setPurity(""); }}
        >
          <input type="hidden" name="metal" value={pool.metal} />
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Grams label="Put in to melt (g)" name="weight" value={melting} onChange={(e) => setMelting(e.target.value)} required />
            <Grams label="Langdi after melting (g)" name="langdi" value={langdi} onChange={(e) => setLangdi(e.target.value)} required />
            <Percent label="Estimated purity (%)" name="estPurity" min="0.001" value={purity || (pool.melting ? String(pool.melting) : "")} onChange={(e) => setPurity(e.target.value)} required />
          </div>
          <label className="flex items-start gap-2 text-sm text-fg-2">
            <input type="checkbox" name="everything" checked={everything} onChange={(e) => setEverything(e.target.checked)} className="mt-0.5 h-4 w-4 accent-accent" />
            <span>This was everything: nothing is left in the box.</span>
          </label>
          {melting !== "" && (
            <p className="text-sm text-fg-2">
              {everything ? <>Against the books: {difference(left)}</> : <>Left after this: {grams(left)}</>}
              {langdi !== "" && <> · {lossText}</>}
            </p>
          )}
          <DateField />
        </AskForm>
      </Card>

      <Card title={`Weigh old ${name}`} hint="Without melting. The books are set to what the scale shows, and the difference is kept below.">
        <AskForm
          action={weighOldMetal}
          submitLabel="Save weighing"
          question={() => `The scale shows ${scale} g and the books ${pool.weight} g. Set the books to ${scale} g${cleaning ? ", the difference being stones / meenakari removed" : ""}?`}
          onDone={() => { setScale(""); setReason("check"); }}
        >
          <input type="hidden" name="metal" value={pool.metal} />
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Grams label="Scale shows (g)" name="weight" min="0" value={scale} onChange={(e) => setScale(e.target.value)} required />
            <SelectField label="Reason" name="reason" value={reason} onChange={(e) => setReason(e.target.value)}
              options={[{ value: "check", label: "Weight check" }, { value: "cleaning", label: "Stones / meenakari removed" }]} />
          </div>
          {scale !== "" && (
            <p className="text-sm text-fg-2">
              {cleaning && Number(scale) < pool.weight
                ? <>Taken off as stones / meenakari: {grams(round(pool.weight - Number(scale)))}</>
                : <>Against the books: {difference(round(pool.weight - Number(scale)))}</>}
            </p>
          )}
          <DateField />
        </AskForm>
      </Card>
    </div>
  );
}

// Old metal, one metal at a time: melt or weigh it by weight, then what it was bought as.
export function OldMetalList({ pools, history, items }: { pools: Pool[]; history: Out[]; items: Row[] }) {
  const [metal, setMetal] = useState<OldMetal>("Gold");
  const pool = pools.find((row) => row.metal === metal)!;

  return (
    <div className="space-y-6">
      <Segmented
        label="Metal"
        value={metal}
        onChange={setMetal}
        options={pools.map((row) => ({ value: row.metal, label: `${row.metal} · ${grams(row.weight)}` }))}
      />

      {/* Keyed by metal, so what was typed for one is not carried to another. */}
      <MetalForms key={metal} pool={pool} />

      <h2 className="text-lg font-semibold text-fg">Melted and weighed</h2>
      <DataTable
        head={["Date", "Entry", "On the books", "Put in", "Langdi", "Melting loss", "Difference", "Left", "By"]}
        right={[2, 3, 4, 5, 6, 7]}
        empty={`Old ${metal.toLowerCase()} has not been melted or weighed yet.`}
        rows={history.filter((row) => row.metal === metal).map((row) => [
          dateOnly(row.date),
          row.melted > 0 ? "Melted" : row.reason === "cleaning" ? "Stones / meenakari removed" : "Weighed",
          grams(row.book),
          row.melted > 0 ? grams(row.melted) : "-",
          row.langdi == null ? "-" : grams(row.langdi),
          row.langdi == null ? "-" : grams(round(row.melted - row.langdi)),
          // A part melt says nothing about what is in the box, so it shows no difference.
          row.melted > 0 && row.short === 0 && row.melted < row.book ? "-" : <span key="d">{row.reason === "cleaning" ? `${grams(row.short)} removed` : difference(row.short)}</span>,
          grams(round(row.book - row.melted - row.short)),
          row.by,
        ])}
      />

      <h2 className="text-lg font-semibold text-fg">Bought</h2>
      <DataTable
        head={["Date", "Customer", "Weight", "Melting", "Value", "Owed", "Source", "Status"]}
        right={[2, 3, 4, 5]}
        empty={`No old ${metal.toLowerCase()} recorded yet.`}
        rows={items.filter((item) => item.metal === metal).map((item) => [
          <Link key="d" href={`/old-gold/${item.id}`} className={linkClass}>{dateOnly(item.date)}</Link>,
          <span key="c" className="font-medium text-fg">{item.customer}</span>,
          grams(item.weight),
          `${item.melting}%`,
          inr(item.amt),
          inr(item.owed),
          item.source,
          item.status === "vault" ? "" : <StatusBadge key="s" tone="zinc">{item.status}</StatusBadge>,
        ])}
      />
    </div>
  );
}
