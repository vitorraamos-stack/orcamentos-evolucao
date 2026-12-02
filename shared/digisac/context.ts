import { z } from "zod";

// The three values passed by Digisac are untrusted references, NOT identity.
const reference = z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/);
export const ticketReferenceSchema = z.object({
  contactId: reference,
  ticketId: reference,
}).strict();
export type DigisacTicketReference = z.infer<typeof ticketReferenceSchema>;
export const digisacContextSchema = ticketReferenceSchema.extend({
  userId: reference,
});
export type DigisacContext = z.infer<typeof digisacContextSchema>;
const briefingRevisionNumber = z.number().int().positive().max(2147483647);
const digisacConsultationSchema = ticketReferenceSchema.extend({
  action: z.literal("consult"),
  userId: reference.optional(),
  briefingId: z.uuid().optional(),
  historyBefore: briefingRevisionNumber.optional(),
});
const digisacBriefingStatusRequestSchema = ticketReferenceSchema.extend({
  action: z.literal("briefing_status"),
  embedSession: z.literal(true).optional(),
});
export const digisacBriefingStatusSchema = z.strictObject({
  hasBriefing: z.boolean(),
  hasEditableDraft: z.boolean(),
  canConsult: z.boolean(),
});
export type DigisacBriefingStatus = z.infer<typeof digisacBriefingStatusSchema>;
export const digisacEmbedSessionSchema = z.strictObject({
  token: z.string().regex(/^v1\.[a-zA-Z0-9_-]+$/).max(24500),
  actorId: z.uuid(),
});
export type DigisacEmbedSession = z.infer<typeof digisacEmbedSessionSchema>;
const digisacCreationSchema = z.discriminatedUnion("action", [
  ticketReferenceSchema.extend({
    action: z.literal("prepare_create"),
    offset: z.number().int().min(0).max(1_000_000).optional(),
  }),
  ticketReferenceSchema.extend({
    action: z.literal("create"),
    id: z.uuid(),
    draft: z.record(z.string(), z.unknown()),
  }),
  ticketReferenceSchema.extend({
    action: z.literal("load_draft"),
    id: z.uuid(),
  }),
  ticketReferenceSchema.extend({
    action: z.literal("save_draft"),
    id: z.uuid(),
    expectedRevision: briefingRevisionNumber,
    draft: z.record(z.string(), z.unknown()),
  }),
]);
export const digisacDraftListSchema = z.array(z.object({
  id: z.uuid(),
  client_name: z.string().nullable(),
  updated_at: z.string(),
}));
export const digisacRequestSchema = z.union([
  digisacContextSchema, digisacBriefingStatusRequestSchema, digisacConsultationSchema, digisacCreationSchema,
]);
export type DigisacRequest = z.infer<typeof digisacRequestSchema>;
export const digisacBriefingStates = ["draft", "linked", "cancelled"] as const;
export type DigisacBriefingState = typeof digisacBriefingStates[number];
export const digisacConsultationChoicesSchema = z.array(z.object({
  id: z.uuid(),
  state: z.enum(digisacBriefingStates),
  revision: briefingRevisionNumber,
  updatedAt: z.iso.datetime({ offset: true }),
}));
export const digisacBriefingChangedFieldsSchema = z.array(z.enum([
  "saleNumber", "clientName", "commercialNotes", "artInstructions", "artDirectionTag",
  "isUrgent", "deadlinePreset", "deliveryDate", "logisticType", "address",
  "itemsAdded", "itemsRemoved", "itemOrder", "item.name", "item.quantity",
  "item.width_cm", "item.height_cm", "item.measurement_unit", "item.description", "item.notes",
]));
export type DigisacBriefingChangedField = z.infer<typeof digisacBriefingChangedFieldsSchema>[number];
export const digisacBriefingHistorySchema = z.object({
  entries: z.array(z.object({
    revision: briefingRevisionNumber,
    occurredAt: z.iso.datetime({ offset: true }),
    event: z.enum(["CREATED", "SAVED", "CANCELLED"]),
    authorName: z.string().nullable(),
    changedFields: digisacBriefingChangedFieldsSchema.nullable().optional(),
  })),
  nextBefore: briefingRevisionNumber.nullable(),
});
export type DigisacBriefingHistory = z.infer<typeof digisacBriefingHistorySchema>;

export function readBriefingAuthorName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  // The existing directory can use an e-mail address as a display-name fallback.
  return name && !name.includes("@") ? name : null;
}

export function readDigisacTicketReference(search: string): DigisacTicketReference | null {
  const params = new URLSearchParams(search);
  if (["contact_id", "ticket_id"].some(key => params.getAll(key).length !== 1)) return null;
  const result = ticketReferenceSchema.safeParse({
    contactId: params.get("contact_id"), ticketId: params.get("ticket_id"),
  });
  return result.success ? result.data : null;
}
export function readDigisacContext(search: string): DigisacContext | null {
  const params = new URLSearchParams(search);
  const keys = ["contact_id", "ticket_id", "user_id"] as const;
  if (keys.some(key => params.getAll(key).length !== 1)) return null;
  const result = digisacContextSchema.safeParse({
    contactId: params.get("contact_id"),
    ticketId: params.get("ticket_id"),
    userId: params.get("user_id"),
  });
  return result.success ? result.data : null;
}
export const contextChecks = [
  "contactId", "ticketId", "ticketContact", "ticketOpen",
  "ticketAssignee", "userId", "accountEmail", "contactName", "contactPhone",
] as const;
export const contextDiagnosticSchema = z.object({
  contactId: z.boolean().nullable(),
  ticketId: z.boolean().nullable(),
  ticketContact: z.boolean().nullable(),
  ticketOpen: z.boolean().nullable(),
  ticketAssignee: z.boolean().nullable(),
  userId: z.boolean().nullable(),
  accountEmail: z.boolean().nullable(),
  contactName: z.boolean().nullable(),
  contactPhone: z.boolean().nullable(),
}).strict();
export type ContextDiagnostic = z.infer<typeof contextDiagnosticSchema>;

export function canConsultDigisacBriefing(checks: Pick<ContextDiagnostic,
  "contactId" | "ticketId" | "ticketContact" | "ticketOpen"
>): boolean {
  return checks.contactId === true && checks.ticketId === true &&
    checks.ticketContact === true && checks.ticketOpen === true;
}
