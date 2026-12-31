import { notFound } from "next/navigation";
import { desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { entity } from "@/db/schema/entities";
import { karigarEntry } from "@/db/schema/sales";
import { addKarigarOpening, giveKarigarFine, giveKarigarLangdi, payKarigar } from "@/app/actions/karigar";
import { ActionForm } from "@/components/ActionForm";
import { ActionPanels } from "@/components/ActionPanels";
import { KarigarEntries } from "@/components/KarigarEntries";
import { DateField, Field, Grams, ModeField, PageHeader, Percent, Rupees, SelectField, Stats } from "@/components/ui";
import { getCurrentUser } from "@/lib/dal";
import { isUuid } from "@/lib/form";
import { karigarBalance } from "@/lib/karigar";
import { fineBalance, labourBalance } from "@/lib/karigar-format";
import { langdiBalances, metalBalances } from "@/lib/metal";
import { grams } from "@/lib/format";
import { STANDARDS } from "@/lib/standards";

const METALS = ["Gold", "Silver"];
const note = <Field label="Note (optional)" name="note" type="text" />;

export default async function KarigarPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const [karigar] = await db.select({ name: entity.name }).from(entity).where(eq(entity.id, id));
  if (!karigar) notFound();

  const [rows, balance, fine, langdi] = await Promise.all([
    db.select().from(karigarEntry).where(eq(karigarEntry.karigar, id)).orderBy(desc(karigarEntry.date), desc(karigarEntry.createdAt)),
    karigarBalance(id),
    metalBalances(),
    langdiBalances(),
  ]);
  const inHand = METALS.map((metal) => `${metal}: ${grams(fine(metal, "995"))} of 995, ${grams(fine(metal, "999"))} of 999`).join(" · ");

  const panels = [
    {
      key: "fine", label: "Give fine", title: "Give fine metal", hint: `In hand. ${inHand}`,
      children: (
        <ActionForm action={giveKarigarFine.bind(null, id)} submitLabel="Record">
          <div className="grid grid-cols-3 gap-4">
            <SelectField label="Metal" name="metal" options={METALS} />
            <SelectField label="Standard" name="standard" options={["995", "999"]} />
            <Grams label="Weight given (g)" name="weight" required />
          </div>
          {note}
          <DateField />
        </ActionForm>
      ),
    },
    {
      key: "langdi", label: "Give langdi", title: "Give langdi",
      hint: `In hand: ${METALS.map((metal) => `${metal} ${grams(langdi(metal))}`).join(", ")}. Counted at the agreed purity: tested less the cut.`,
      children: (
        <ActionForm action={giveKarigarLangdi.bind(null, id)} submitLabel="Record">
          <div className="grid grid-cols-2 gap-4">
            <SelectField label="Metal" name="metal" options={METALS} />
            <Grams label="Langdi weight (g)" name="weight" required />
            <Percent label="Tested purity (%)" name="testedPurity" min="0.001" required />
            <Percent label="Purity cut (%)" name="purityCut" min="0" defaultValue="0" />
            <Grams label="Refining deduction (g)" name="deduction" min="0" defaultValue="0" />
            <SelectField label="Fine counted in" name="standard" defaultValue="100" options={[...STANDARDS]} />
          </div>
          {note}
          <DateField />
        </ActionForm>
      ),
    },
    {
      key: "metal-cash", label: "Pay cash for metal", title: "Pay for metal at an agreed rate",
      children: (
        <ActionForm action={payKarigar.bind(null, id, "metal_cash")} submitLabel="Record payment">
          <div className="grid grid-cols-2 gap-4">
            <SelectField label="Metal" name="metal" options={METALS} />
            <SelectField label="Fine counted in" name="standard" defaultValue="100" options={[...STANDARDS]} />
            <Grams label="Grams paid for" name="weight" required />
            <Rupees label="Rate (₹ per gram)" name="rate" required />
          </div>
          <ModeField label="Paid from" />
          {note}
          <DateField />
        </ActionForm>
      ),
    },
    {
      key: "labour", label: "Pay labour", title: "Pay making and charges",
      children: (
        <ActionForm action={payKarigar.bind(null, id, "labour_cash")} submitLabel="Record payment">
          <Rupees label="Amount (₹)" name="amt" defaultValue={balance.labour > 0 ? balance.labour : undefined} required />
          <ModeField label="Paid from" />
          {note}
          <DateField />
        </ActionForm>
      ),
    },
    ...(user.role === "owner" ? [{
      key: "opening", label: "Opening balance", title: "What already stood before this account", hint: "Metal is entered as pure (100) grams. No stock or cash moves.",
      children: (
        <ActionForm action={addKarigarOpening.bind(null, id)} submitLabel="Add">
          <div className="grid grid-cols-3 gap-4">
            <SelectField label="In" name="what" options={[{ value: "Gold", label: "Gold (g)" }, { value: "Silver", label: "Silver (g)" }, { value: "labour", label: "Labour (₹)" }]} />
            <SelectField label="Who owes" name="side" options={[{ value: "owes", label: "Shop owes them" }, { value: "holds", label: "They hold the shop's" }]} />
            <Field label="Figure" name="value" type="number" step="0.001" min="0.001" required />
          </div>
          {note}
          <DateField />
        </ActionForm>
      ),
    }] : []),
  ];

  return (
    <div className="space-y-6">
      <PageHeader title={karigar.name ?? "Karigar"} subtitle="Karigar account. Fine metal is shown in 100." back={{ href: "/repairs/karigar", label: "Karigar accounts" }} />
      <Stats items={[
        { name: "Gold", value: fineBalance(balance.gold) },
        { name: "Silver", value: fineBalance(balance.silver) },
        { name: "Labour", value: labourBalance(balance.labour) },
      ]} />
      <ActionPanels panels={panels} />
      <KarigarEntries rows={rows} role={user.role} empty="Nothing on this account yet." />
    </div>
  );
}
