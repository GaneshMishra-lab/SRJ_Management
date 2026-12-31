import { notFound } from "next/navigation";
import { CorrectCustomerCard } from "@/components/CorrectCustomerCard";
import { KarigarEntries } from "@/components/KarigarEntries";
import { KarigarJobFields } from "@/components/KarigarJobFields";
import Link from "next/link";
import { asc, eq } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@/db";
import { entity } from "@/db/schema/entities";
import { itemRepairing, itemRepairingPayment, itemStock, karigarEntry } from "@/db/schema/sales";
import { addRepairPayment, markRepaired, receiveStockRepair, returnRepair, sendRepair } from "@/app/actions/repairs";
import { addKarigarJob } from "@/app/actions/karigar";
import { ActionForm } from "@/components/ActionForm";
import { Card, DateField, EntityFields, Grams, ModeField, PageHeader, Rupees, Stats, StatusBadge, linkClass } from "@/components/ui";
import { getCurrentUser } from "@/lib/dal";
import { listEntities } from "@/lib/entities";
import { isUuid } from "@/lib/form";
import { dateTime, grams, inr } from "@/lib/format";
import { round2 } from "@/lib/pricing";

export default async function RepairPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  const { id } = await params;
  if (!isUuid(id)) notFound();

  const karigar = alias(entity, "karigar");
  const [row] = await db
    .select({ repair: itemRepairing, customerName: entity.name, karigarName: karigar.name, metal: itemStock.metal })
    .from(itemRepairing)
    .leftJoin(entity, eq(itemRepairing.customer, entity.id))
    .leftJoin(karigar, eq(itemRepairing.karigar, karigar.id))
    .leftJoin(itemStock, eq(itemRepairing.item, itemStock.id))
    .where(eq(itemRepairing.id, id));
  if (!row) notFound();

  const { repair } = row;
  const payments = await db.select().from(itemRepairingPayment).where(eq(itemRepairingPayment.repair, id)).orderBy(asc(itemRepairingPayment.date));
  const karigars = await listEntities(["supplier"]);
  const jobs = await db.select().from(karigarEntry).where(eq(karigarEntry.repair, id)).orderBy(asc(karigarEntry.date), asc(karigarEntry.createdAt));
  const ownPiece = Boolean(repair.item);
  const due = round2((repair.amt ?? 0) - (repair.paidAmt ?? 0));
  const weightDiff = repair.returnedWeight != null ? (repair.returnedWeight ?? 0) - (repair.receivedWeight ?? 0) : null;

  return (
    <div className="space-y-6">
      <PageHeader
        back={{ href: "/repairs", label: "Repairs" }}
        title={<>{repair.desc} <StatusBadge tone={repair.status === "returned" ? "emerald" : "amber"}>{repair.status}</StatusBadge></>}
        subtitle={ownPiece
          ? <>Shop stock · <Link href={`/inventory/${repair.item}`} className={linkClass}>see the piece</Link></>
          : row.customerName ?? "Unknown customer"}
      />

      <Stats items={[
        { name: ownPiece ? "Weight sent" : "Weight received", value: grams(repair.receivedWeight) },
        { name: ownPiece ? "Weight back" : "Weight returned", value: repair.returnedWeight != null ? grams(repair.returnedWeight) : "-" },
        ...(ownPiece ? [] : [{ name: "Charge", value: inr(repair.amt) }, { name: "Still due", value: inr(due) }]),
      ]} />

      <Card title="Life cycle">
        <ul className="space-y-2 text-sm text-fg-2">
          {!ownPiece && <li>{dateTime(repair.receivedDate)} · taken in at {grams(repair.receivedWeight)}</li>}
          {repair.sentDate && <li>{dateTime(repair.sentDate)} · sent to {row.karigarName ?? "karigar"}</li>}
          {!ownPiece && repair.doneDate && <li>{dateTime(repair.doneDate)} · repaired, charge {inr(repair.amt)}</li>}
          {repair.returnedDate && (
            <li>
              {dateTime(repair.returnedDate)} · {ownPiece ? "back in stock at" : "returned to customer at"} {grams(repair.returnedWeight)}
              {weightDiff !== null && weightDiff !== 0 && <span className="text-accent"> ({weightDiff > 0 ? "+" : ""}{weightDiff.toFixed(3)} g against {ownPiece ? "sent" : "received"})</span>}
            </li>
          )}
          {payments.map((payment) => (
            <li key={payment.id} className="text-fg-2">{dateTime(payment.date)} · received {inr(payment.amt)} by {payment.mode}</li>
          ))}
        </ul>
      </Card>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {repair.status === "taken" && (
          <Card title="Send for repair">
            <ActionForm action={sendRepair.bind(null, id)} submitLabel="Send out">
              <EntityFields label="Karigar" entities={karigars} newLabel="Or a new karigar" />
              <DateField />
            </ActionForm>
          </Card>
        )}

        {ownPiece && repair.status === "sent for repair" && (
          <Card title="Piece came back" hint="Weigh it. It goes back into stock under the same label.">
            <ActionForm action={receiveStockRepair.bind(null, id)} submitLabel="Take back into stock">
              <Grams label="Net weight now (g)" name="weight" defaultValue={repair.receivedWeight ?? undefined} required />
              <DateField />
            </ActionForm>
          </Card>
        )}

        {repair.karigar && (
          <Card title="Karigar's metal and labour" hint={<>Goes to <Link href={`/repairs/karigar/${repair.karigar}`} className={linkClass}>{row.karigarName ?? "the karigar"}&apos;s account</Link>. Add one line for each purity used.</>}>
            <ActionForm key={jobs.length} action={addKarigarJob.bind(null, id)} submitLabel="Add to account">
              <KarigarJobFields metal={row.metal === "Silver" ? "Silver" : "Gold"} />
              <DateField />
            </ActionForm>
          </Card>
        )}

        {!ownPiece && (repair.status === "taken" || repair.status === "sent for repair") && (
          <Card title="Repair done" hint={repair.status === "taken" ? "Use this directly if it was repaired in the shop." : "The item is back at the shop."}>
            <ActionForm action={markRepaired.bind(null, id)} submitLabel="Mark as repaired">
              <Rupees label="Charge to customer (₹)" name="amt" min="0" defaultValue={repair.amt ?? undefined} required />
              <DateField />
            </ActionForm>
          </Card>
        )}

        {repair.status === "repaired" && (
          <Card title="Return to customer" hint="Weigh it in front of the customer.">
            <ActionForm action={returnRepair.bind(null, id)} submitLabel="Hand back">
              <Grams label="Weight returned (g)" name="returnedWeight" defaultValue={repair.receivedWeight ?? undefined} required />
              <DateField />
            </ActionForm>
          </Card>
        )}

        {due > 0 && (repair.status === "repaired" || repair.status === "returned") && (
          <Card title="Receive payment">
            <ActionForm action={addRepairPayment.bind(null, id)} submitLabel="Record payment">
              <Rupees label="Amount (₹)" name="amt" max={due} required />
              <ModeField label="Received in" />
              <DateField />
            </ActionForm>
          </Card>
        )}

        {user.role === "owner" && !ownPiece && <CorrectCustomerCard kind="repair" id={id} />}
      </div>

      {jobs.length > 0 && <KarigarEntries rows={jobs} role={user.role} empty="" />}
    </div>
  );
}
