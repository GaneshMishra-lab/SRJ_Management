import { correctCustomer } from "@/app/actions/correct-customer";
import { ActionForm } from "@/components/ActionForm";
import { Card, EntityFields, Field, Notice } from "@/components/ui";
import { correctionPlan, KIND_LABEL, type CorrectKind } from "@/lib/customer-correct";
import { db } from "@/db";
import { CUSTOMER_TYPES, listEntities } from "@/lib/entities";

// Owner only, at the foot of a record's page: puts a record entered under the wrong customer under
// the right one. Shows what moves, or why it cannot. Render it only for the owner.
export async function CorrectCustomerCard({ kind, id }: { kind: CorrectKind; id: string }) {
  const [plan, people] = await Promise.all([correctionPlan(db, kind, id), listEntities(CUSTOMER_TYPES)]);
  if (!plan) return null;
  const others = people.filter((person) => person.id !== plan.customer);
  const label = KIND_LABEL[kind];

  return (
    <Card title="Wrong customer? Correct it" hint={`Owner only. For a ${label} entered under the wrong person. Amounts, dates and the cash book stay as they are; only whose name it is under changes, on earlier days too.`}>
      {plan.blocked ? (
        <Notice tone="warn">{plan.blocked}</Notice>
      ) : (
        <ActionForm action={correctCustomer.bind(null, kind, id)} submitLabel="Move to this customer" tone="secondary">
          <p className="text-sm text-fg-2">
            {plan.moves} move from <strong>{plan.customerName ?? "no customer"}</strong> to the customer you choose.
          </p>
          <EntityFields label="Right customer" entities={others} />
          <Field label="Reason" name="reason" type="text" required minLength={3} placeholder="e.g. Entered under Ayush by mistake; it is Madhu's" />
        </ActionForm>
      )}
    </Card>
  );
}
