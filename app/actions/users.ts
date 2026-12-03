"use server";

import bcrypt from "bcryptjs";
import { eq, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { entity, loginAttempt, users } from "@/db/schema/entities";
import { logAudit, requireOwner } from "@/lib/dal";
import { DEMO_MESSAGE, isDemo } from "@/lib/demo";

export type StaffFormState = { error?: string; success?: string } | undefined;

export async function createStaffUser(_prev: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const owner = await requireOwner();
  if (isDemo) return { error: DEMO_MESSAGE };

  const name = String(formData.get("name") ?? "").trim();
  const username = String(formData.get("username") ?? "").trim().toLowerCase();
  const contact = String(formData.get("contact") ?? "").trim();
  const password = String(formData.get("password") ?? "");

  if (!name || !username) return { error: "Name and username are required." };
  if (password.length < 8) return { error: "Password must be at least 8 characters." };

  const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.username, username));
  if (existing) return { error: "That username is already taken." };

  const passwordHash = await bcrypt.hash(password, 10);

  await db.transaction(async (tx) => {
    const [staff] = await tx.insert(entity).values({
      name,
      type: "staff",
      contact: contact || null,
    }).returning();

    await tx.insert(users).values({
      name,
      username,
      passwordHash,
      role: "staff",
      entity: staff.id,
    });

    await logAudit(tx, owner.id, {
      tableName: "entity",
      recordId: staff.id,
      action: "insert",
      newValues: { ...staff, username, role: "staff" },
    });
  });

  revalidatePath("/users");
  return { success: `Login created for ${name}.` };
}

export async function setUserActive(userId: number, isActive: boolean) {
  const owner = await requireOwner();
  if (isDemo || userId === owner.id) return;

  const [updated] = await db.update(users)
    .set({ isActive })
    .where(eq(users.id, userId))
    .returning({ entity: users.entity, username: users.username });

  if (updated?.entity) {
    await logAudit(db, owner.id, {
      tableName: "entity",
      recordId: updated.entity,
      action: "update",
      oldValues: { username: updated.username, isActive: !isActive },
      newValues: { username: updated.username, isActive },
    });
  }

  revalidatePath("/users");
}

// The owner sets a new password for a staff login. Any device the staff member is signed in on is
// signed out, and a lock from wrong tries on that username is lifted.
export async function changeStaffPassword(userId: number, _prev: StaffFormState, formData: FormData): Promise<StaffFormState> {
  const owner = await requireOwner();
  if (isDemo) return { error: DEMO_MESSAGE };

  const password = String(formData.get("password") ?? "");
  const confirm = String(formData.get("confirm") ?? "");
  if (password.length < 8) return { error: "Password must be at least 8 characters." };
  if (password !== confirm) return { error: "The two passwords do not match." };

  const [staff] = await db.select({ role: users.role, username: users.username, entity: users.entity })
    .from(users).where(eq(users.id, userId));
  if (!staff || staff.role !== "staff") return { error: "Only a staff login's password can be changed here." };

  const passwordHash = await bcrypt.hash(password, 10);

  await db.transaction(async (tx) => {
    await tx.update(users)
      // Whole seconds, as a session's sign-in time is kept in whole seconds.
      .set({ passwordHash, sessionsValidFrom: sql`date_trunc('second', now())` })
      .where(eq(users.id, userId));
    await tx.delete(loginAttempt).where(eq(loginAttempt.username, staff.username));
    if (staff.entity) {
      await logAudit(tx, owner.id, {
        tableName: "entity",
        recordId: staff.entity,
        action: "update",
        newValues: { username: staff.username, passwordChanged: true },
      });
    }
  });

  revalidatePath("/users");
  return { success: `Password changed for ${staff.username}. They are signed out everywhere.` };
}
