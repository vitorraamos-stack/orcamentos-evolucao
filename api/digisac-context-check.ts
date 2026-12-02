import { createClient } from "@supabase/supabase-js";
import {
  canConsultDigisacBriefing, digisacBriefingChangedFieldsSchema, digisacDraftListSchema, digisacRequestSchema,
  readBriefingAuthorName, type DigisacBriefingState,
} from "../shared/digisac/context.js";
import { inspectDigisacConsultation, inspectDigisacContext } from "./_shared/digisac/contextDiagnostic.js";
import { DigisacClientError, digisacReadClientFromEnv } from "./_shared/digisac/readClient.js";
import { openEmbeddedSession, sealEmbeddedSession } from "./_shared/digisac/embeddedSession.js";

const historyPageSize = 20;
const historyColumns = "history:commercial_briefing_revisions(revision, occurred_at, event, actor_id, changed_fields)";
const briefingState = (row: { cancelled_at?: string | null; os_id?: string | null }): DigisacBriefingState =>
  row.cancelled_at ? "cancelled" : row.os_id ? "linked" : "draft";

// Diagnostic and consultation are manager-only. Creation uses the commercial
// role and runs the existing draft RPC under the authenticated user's JWT.
export default async function handler(req: any, res: any) {
  res.setHeader("Cache-Control", "private, no-store, max-age=0");
  res.setHeader("X-Content-Type-Options", "nosniff");
  const reply = (status: number, code: string, details?: Record<string, unknown>) =>
    res.status(status).json({ ok: status === 200, code, ...details });

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return reply(405, "METHOD_NOT_ALLOWED");
  }
  const credential = req.headers?.authorization;
  const embedded = typeof credential === "string" && credential.startsWith("Digisac ");
  const signedIn = typeof credential === "string" && credential.startsWith("Bearer ") &&
    credential.length > 7 && credential.length <= 16384;
  if (!embedded && !signedIn)
    return reply(401, "UNAUTHENTICATED");
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return reply(503, "SERVER_CONFIG");

  try {
    const grant = embedded ? openEmbeddedSession(key, credential.slice(8)) : null;
    if (embedded && !grant) return reply(401, "EMBED_SESSION_EXPIRED");
    const authorization = grant ? "Bearer " + grant.accessToken : credential;
    const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: auth, error: authError } = await db.auth.getUser(authorization.slice(7));
    if (authError || !auth.user || auth.user.is_anonymous || (grant && grant.actorId !== auth.user.id))
      return reply(401, grant ? "EMBED_SESSION_EXPIRED" : "UNAUTHENTICATED");
    const [profile, access] = await Promise.all([
      db.from("profiles").select("role").eq("id", auth.user.id).maybeSingle(),
      db.rpc("has_module_access", { uid: auth.user.id, module_key: "hub_os" }),
    ]);
    if (profile.error || access.error || access.data !== true)
      return reply(403, "FORBIDDEN");

    let payload: unknown = req.body;
    if (typeof payload === "string") {
      if (payload.length > 4_400_000) return reply(400, "INVALID_CONTEXT");
      try { payload = JSON.parse(payload); } catch { return reply(400, "INVALID_CONTEXT"); }
    }
    const parsed = digisacRequestSchema.safeParse(payload);
    if (!parsed.success) return reply(400, "INVALID_CONTEXT");
    const refs = parsed.data;
    const role = profile.data?.role ?? "";
    const isManager = ["gerente", "admin"].includes(role);
    const action = "action" in refs ? refs.action : null;
    const editingDraft = action === "load_draft" || action === "save_draft";
    const commercialAction = editingDraft || action === "briefing_status" || action === "prepare_create" || action === "create";
    const canEdit = isManager || ["consultor", "consultor_vendas"].includes(role);
    if (commercialAction ? !canEdit : !isManager) return reply(403, "FORBIDDEN");
    if (grant && ((!commercialAction && action !== "consult") || refs.contactId !== grant.contactId || refs.ticketId !== grant.ticketId ||
        ("embedSession" in refs && refs.embedSession))) {
      return reply(403, "FORBIDDEN");
    }
    if (editingDraft && !grant) return reply(403, "FORBIDDEN");
    if ("action" in refs) {
      if (!editingDraft) {
        const client = digisacReadClientFromEnv();
        const [contact, ticket] = await Promise.all([
          client.getContact(refs.contactId),
          client.getTicket(refs.ticketId),
        ]);
        if (!canConsultDigisacBriefing(inspectDigisacConsultation(refs, contact, ticket))) {
          return reply(422, "CONTEXT_NOT_VERIFIED");
        }
      }
      const publicKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
      if (!publicKey) return reply(503, "SERVER_CONFIG");
      // The user's JWT applies row permissions and determines the draft owner.
      const actor = createClient(url, publicKey, {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { headers: { Authorization: authorization } },
      });
      if (refs.action === "load_draft" || refs.action === "save_draft") {
        // Scope both operations to this actor's editable record from this attendance.
        const { data: row, error: readError } = await actor.from("commercial_briefings")
          .select(refs.action === "load_draft" ? "*" : "id")
          .eq("id", refs.id)
          .eq("consultant_id", auth.user.id)
          .eq("digisac_contact_id", refs.contactId)
          .eq("digisac_ticket_id", refs.ticketId)
          .is("cancelled_at", null)
          .is("os_id", null)
          .maybeSingle();
        if (readError) return reply(503, "SERVER_UNAVAILABLE");
        if (!row) return reply(404, "BRIEFING_NOT_FOUND");
        if (refs.action === "load_draft") return reply(200, "BRIEFING_LOADED", { briefing: row });
        const { data, error } = await actor.rpc("commercial_briefing_save", {
          p_id: refs.id,
          p_expected_revision: refs.expectedRevision,
          p_draft: refs.draft,
        });
        if (error?.code === "40001") return reply(409, "BRIEFING_CONFLICT");
        if (error?.code === "42501") return reply(403, "FORBIDDEN");
        if (error?.code === "22023") return reply(422, "BRIEFING_INVALID");
        if (error || !data) return reply(503, "SERVER_UNAVAILABLE");
        return reply(200, "BRIEFING_SAVED", { briefing: data });
      }
      // Legacy records may have a contact only. Never include another ticket.
      const consultableTickets = "digisac_ticket_id.eq." + refs.ticketId + ",digisac_ticket_id.is.null";
      if (refs.action === "briefing_status") {
        const existing = actor.from("commercial_briefings").select("id").eq("digisac_contact_id", refs.contactId);
        const drafts = actor.from("commercial_briefings").select("id")
          .eq("digisac_contact_id", refs.contactId)
          .eq("digisac_ticket_id", refs.ticketId)
          .eq("consultant_id", auth.user.id)
          .is("cancelled_at", null)
          .is("os_id", null);
        const [briefings, editable] = await Promise.all([
          (isManager ? existing.or(consultableTickets) : existing.eq("digisac_ticket_id", refs.ticketId)
            .eq("consultant_id", auth.user.id)).limit(1),
          drafts.limit(1),
        ]);
        if (briefings.error || editable.error || !Array.isArray(briefings.data) || !Array.isArray(editable.data)) {
          return reply(503, "SERVER_UNAVAILABLE");
        }
        const hasEditableDraft = editable.data.length > 0;
        const hasBriefing = hasEditableDraft || briefings.data.length > 0;
        const session = refs.embedSession ? {
          actorId: auth.user.id,
          token: sealEmbeddedSession(key, {
            actorId: auth.user.id, accessToken: authorization.slice(7),
            contactId: refs.contactId, ticketId: refs.ticketId,
          }),
        } : undefined;
        return reply(200, "BRIEFING_STATUS", {
          status: { hasBriefing, hasEditableDraft, canConsult: isManager && hasBriefing },
          ...(session && { session }),
        });
      }
      if (refs.action === "prepare_create") {
        const offset = refs.offset ?? 0;
        const { data, error } = await actor.from("commercial_briefings")
          .select("id, client_name:draft->>clientName, updated_at")
          .eq("consultant_id", auth.user.id)
          .eq("digisac_contact_id", refs.contactId)
          .eq("digisac_ticket_id", refs.ticketId)
          .is("cancelled_at", null)
          .is("os_id", null)
          .order("updated_at", { ascending: false })
          .order("id", { ascending: true })
          .range(offset, offset + 50);
        const matches = digisacDraftListSchema.safeParse(data);
        if (error || !matches.success) return reply(503, "SERVER_UNAVAILABLE");
        return reply(200, "BRIEFING_READY", {
          drafts: matches.data.slice(0, 50),
          hasMore: matches.data.length > 50,
        });
      }
      if (refs.action === "create") {
        const { data, error } = await actor.rpc("commercial_briefing_create_for_digisac", {
          p_id: refs.id,
          p_contact_id: refs.contactId,
          p_ticket_id: refs.ticketId,
          p_draft: refs.draft,
        });
        if (error?.code === "42501") return reply(403, "FORBIDDEN");
        if (error?.code === "22023") return reply(422, "BRIEFING_INVALID");
        if (error) return reply(503, "SERVER_UNAVAILABLE");
        if (data === null) return reply(200, "BRIEFING_EXISTS");
        if (data !== refs.id) return reply(503, "SERVER_UNAVAILABLE");
        return reply(200, "BRIEFING_CREATED");
      }

      const historyOnly = refs.historyBefore !== undefined;
      let consultation = actor.from("commercial_briefings")
        .select(historyOnly ? historyColumns :
          `id, draft, revision, cancelled_at, os_id, saves:commercial_briefing_revisions(occurred_at, actor_id), ${historyColumns}`)
        .eq("digisac_contact_id", refs.contactId)
        .or(consultableTickets)
        .order("revision", { ascending: false, referencedTable: "history" })
        .limit(historyPageSize + 1, { referencedTable: "history" });
      if (refs.briefingId) consultation = consultation.eq("id", refs.briefingId);
      if (historyOnly) {
        consultation = consultation.lt("history.revision", refs.historyBefore);
      } else {
        // A cancellation is a history event, but does not save the draft.
        consultation = consultation.in("saves.event", ["CREATED", "SAVED"])
          .order("revision", { ascending: false, referencedTable: "saves" })
          .limit(1, { referencedTable: "saves" });
      }
      const { data, error } = await consultation.limit(2);
      if (error || !Array.isArray(data)) return reply(503, "SERVER_UNAVAILABLE");
      if (data.length === 0) return reply(200, "BRIEFING_NOT_FOUND");
      if (data.length > 1) {
        if (historyOnly) return reply(200, "BRIEFING_AMBIGUOUS");
        const choices = await actor.from("commercial_briefings").select("id, revision, updated_at, cancelled_at, os_id")
          .eq("digisac_contact_id", refs.contactId)
          .or(consultableTickets)
          .order("updated_at", { ascending: false })
          .order("id", { ascending: true })
          .limit(1000);
        if (choices.error || !Array.isArray(choices.data)) return reply(503, "SERVER_UNAVAILABLE");
        return reply(200, "BRIEFING_AMBIGUOUS", {
          choices: choices.data.map(row => ({
            id: row.id, state: briefingState(row), revision: row.revision, updatedAt: row.updated_at,
          })),
        });
      }
      const row = data[0] as {
        id?: string;
        draft?: unknown;
        revision?: number;
        cancelled_at?: string | null;
        os_id?: string | null;
        saves?: { actor_id: string; occurred_at: string }[];
        history?: { actor_id: string; revision: number; occurred_at: string; event: string; changed_fields?: unknown }[];
      };
      const lastSave = row.saves?.[0];
      const page = (row.history ?? []).slice(0, historyPageSize);
      const authorIds = new Set(page.map(event => event.actor_id));
      if (lastSave?.actor_id) authorIds.add(lastSave.actor_id);
      const authorNames = new Map<string, string | null>();
      if (authorIds.size) {
        const { data: authors, error: authorError } = await actor.rpc("get_user_display_names", {
          user_ids: Array.from(authorIds),
        });
        if (!authorError && Array.isArray(authors)) {
          for (const author of authors) {
            if (authorIds.has(author.id)) authorNames.set(author.id, readBriefingAuthorName(author.full_name));
          }
        }
      }
      const history = {
        entries: page.map(event => ({
          revision: event.revision,
          occurredAt: event.occurred_at,
          event: event.event,
          authorName: authorNames.get(event.actor_id) ?? null,
          changedFields: digisacBriefingChangedFieldsSchema.safeParse(event.changed_fields).data ?? null,
        })),
        nextBefore: (row.history?.length ?? 0) > historyPageSize ? page[page.length - 1].revision : null,
      };
      if (historyOnly) return reply(200, "BRIEFING_HISTORY", { history });

      const state = briefingState(row);
      return reply(200, "BRIEFING_FOUND", {
        briefingId: row.id,
        briefing: { draft: row.draft, state },
        revision: row.revision,
        lastSavedAt: lastSave?.occurred_at ?? null,
        lastSavedBy: lastSave ? authorNames.get(lastSave.actor_id) ?? null : null,
        history,
      });
    }

    const client = digisacReadClientFromEnv();
    const [contact, ticket, user] = await Promise.all([
      client.getContact(refs.contactId),
      client.getTicket(refs.ticketId),
      client.getUser(refs.userId),
    ]);
    const confirmedEmail = auth.user.email_confirmed_at && typeof auth.user.email === "string"
      ? auth.user.email : null;
    return reply(200, "CONTEXT_INSPECTED", {
      checks: inspectDigisacContext(refs, { contact, ticket, user }, confirmedEmail),
    });
  } catch (cause) {
    if (cause instanceof DigisacClientError) {
      switch (cause.code) {
        case "configuration": return reply(503, "DIGISAC_CONFIG");
        case "unauthorized": return reply(502, "DIGISAC_UNAUTHORIZED");
        case "not_found": return reply(404, "DIGISAC_REFERENCE_NOT_FOUND");
        case "rate_limited": return reply(429, "DIGISAC_RATE_LIMITED");
        default: return reply(502, "DIGISAC_UNAVAILABLE");
      }
    }
    return reply(503, "SERVER_UNAVAILABLE");
  }
}
