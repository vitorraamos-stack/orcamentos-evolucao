import { Fragment, useCallback, useEffect, useId, useRef, useState } from "react";
import { z } from "zod";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  contextChecks, contextDiagnosticSchema, digisacBriefingStatusSchema, digisacEmbedSessionSchema, ticketReferenceSchema,
  digisacBriefingHistorySchema, digisacBriefingStates, digisacConsultationChoicesSchema, digisacContextSchema,
  readBriefingAuthorName, readDigisacContext, readDigisacTicketReference,
  type ContextDiagnostic, type DigisacBriefingChangedField, type DigisacBriefingHistory, type DigisacBriefingStatus,
  type DigisacContext, type DigisacEmbedSession, type DigisacTicketReference,
} from "@shared/digisac/context";
import CommercialBriefingPanel from "./CommercialBriefingPanel";
import DigisacBriefingWorkspace, { DigisacDraftWorkspace } from "./DigisacBriefingCreation";
import { commercialBriefingDraftSchema } from "./commercialBriefingDomain";
import {
  messages, readErrorCode, requestDigisacContext, requestEmbeddedDigisacContext, requestTimeout, type DigisacContextRequester,
} from "./digisacContextRequest";
const labels: Record<typeof contextChecks[number], string> = {
  contactId: "Contato encontrado e ID confere",
  ticketId: "Chamado encontrado e ID confere",
  ticketContact: "Chamado pertence ao contato",
  ticketOpen: "Chamado aberto",
  ticketAssignee: "Responsável do chamado confere",
  userId: "Usuário encontrado e ID confere",
  accountEmail: "E-mail coincide com a conta EvoluSystem",
  contactName: "Nome disponível na resposta",
  contactPhone: "Telefone disponível na resposta",
};

const resultMessage = "evolusystem:digisac-context-result";
const readyMessage = "evolusystem:digisac-context-ready";
const requestMessage = "evolusystem:digisac-context-request";
const popupTimeout = 45000;
const consultationFragment = "#consultar?";
const creationFragment = "#criar?";
const sessionOperationSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("status"), refs: ticketReferenceSchema, embedded: z.boolean() }),
  z.object({ operation: z.literal("diagnostic"), refs: digisacContextSchema }),
]);
type SessionOperation = z.infer<typeof sessionOperationSchema>;
const sessionResultSchema = z.union([
  z.object({ status: digisacBriefingStatusSchema, session: digisacEmbedSessionSchema.optional() }),
  z.object({ checks: contextDiagnosticSchema }),
  z.object({ code: z.string() }),
]);
type SessionResult = z.infer<typeof sessionResultSchema>;

async function runSessionOperation(operation: SessionOperation, signal: AbortSignal, token?: string): Promise<SessionResult> {
  try {
    if (operation.operation === "status") {
      const request = { ...operation.refs, action: "briefing_status" } as const;
      const { ok, body } = token ? await requestEmbeddedDigisacContext(request, signal, token)
        : await requestDigisacContext({ ...request, embedSession: operation.embedded ? true : undefined }, signal);
      const parsed = digisacBriefingStatusSchema.safeParse(body?.status);
      if (!ok || body?.code !== "BRIEFING_STATUS" || !parsed.success) return { code: readErrorCode(body?.code) };
      if (!operation.embedded || token) return { status: parsed.data };
      const session = digisacEmbedSessionSchema.safeParse(body.session);
      return session.success ? { status: parsed.data, session: session.data } : { code: "SERVER_UNAVAILABLE" };
    }
    const { ok, body } = await requestDigisacContext(operation.refs, signal);
    const parsed = contextDiagnosticSchema.safeParse(body?.checks);
    if (ok && body?.code === "CONTEXT_INSPECTED" && parsed.success) {
      return { checks: parsed.data };
    }
    return { code: readErrorCode(body?.code) };
  } catch {
    return { code: "SERVER_UNAVAILABLE" };
  }
}

const briefingSchema = z.strictObject({
  draft: commercialBriefingDraftSchema,
  state: z.enum(digisacBriefingStates),
});
const briefingRevisionSchema = z.number().int().positive();
const briefingSaveTimestampSchema = z.iso.datetime({ offset: true }).nullable();
const briefingSaveTimeFormat = new Intl.DateTimeFormat("pt-BR", {
  dateStyle: "short",
  timeStyle: "short",
  timeZone: "America/Sao_Paulo",
});
const briefingStateLabels = {
  draft: "Em preenchimento",
  linked: "Vinculado à OS",
  cancelled: "Cancelado",
};
type ConsultationResult =
  | {
    kind: "found";
    briefingId?: string;
    briefing: z.infer<typeof briefingSchema>;
    revision: number;
    lastSavedAt: string | null;
    lastSavedBy: string | null;
    history: DigisacBriefingHistory | null;
  }
  | { kind: "none" | "multiple" }
  | { kind: "choices"; choices: z.infer<typeof digisacConsultationChoicesSchema> }
  | { kind: "error"; message: string };
type ConsultationReference = DigisacTicketReference & { briefingId?: string };

async function consultBriefing(
  refs: ConsultationReference, signal: AbortSignal, request: DigisacContextRequester,
): Promise<ConsultationResult> {
  try {
    const { ok, body } = await request({ ...refs, action: "consult" }, signal);
    if (!ok) return { kind: "error", message: body?.code === "EMBED_SESSION_EXPIRED"
      ? "A sessão usada para consultar este briefing expirou." : messages[readErrorCode(body?.code)] };
    if (body?.code === "BRIEFING_NOT_FOUND") return { kind: "none" };
    if (body?.code === "BRIEFING_AMBIGUOUS") {
      const choices = digisacConsultationChoicesSchema.safeParse(body.choices);
      return choices.success && choices.data.length > 0
        ? { kind: "choices", choices: choices.data } : { kind: "multiple" };
    }
    const parsed = briefingSchema.safeParse(body?.briefing);
    const revision = briefingRevisionSchema.safeParse(body?.revision);
    if (body?.code === "BRIEFING_FOUND" && parsed.success && revision.success) {
      const timestamp = briefingSaveTimestampSchema.safeParse(body?.lastSavedAt);
      return {
        kind: "found",
        briefingId: z.uuid().safeParse(body.briefingId).data,
        briefing: parsed.data,
        revision: revision.data,
        lastSavedAt: timestamp.data ?? null,
        lastSavedBy: readBriefingAuthorName(body?.lastSavedBy),
        history: digisacBriefingHistorySchema.safeParse(body?.history).data ?? null,
      };
    }
  } catch {
    // Use the same message for network and malformed server responses.
  }
  return { kind: "error", message: "Não foi possível consultar o briefing comercial." };
}

const revisionEventLabels = { CREATED: "Criação", SAVED: "Salvamento", CANCELLED: "Cancelamento" };
const changedFieldLabels: Record<DigisacBriefingChangedField, string> = {
  saleNumber: "Número da venda",
  clientName: "Nome do cliente",
  commercialNotes: "Observações comerciais",
  artInstructions: "Orientações internas para Arte",
  artDirectionTag: "Tipo de Arte",
  isUrgent: "Prioridade",
  deadlinePreset: "Prazo previsto",
  deliveryDate: "Data de entrega",
  logisticType: "Tipo de logística",
  address: "Endereço",
  itemsAdded: "Inclusão de itens",
  itemsRemoved: "Remoção de itens",
  itemOrder: "Ordem dos itens",
  "item.name": "Nome de item",
  "item.quantity": "Quantidade de item",
  "item.width_cm": "Largura de item",
  "item.height_cm": "Altura de item",
  "item.measurement_unit": "Unidade de medida de item",
  "item.description": "Descrição de item",
  "item.notes": "Observações de item",
};

export function RevisionChangeDetails({ entry }: { entry: DigisacBriefingHistory["entries"][number] }) {
  if (entry.event === "CREATED") return <p>Criação do briefing. Esta é a primeira revisão.</p>;
  if (entry.event === "CANCELLED") return <p>O briefing foi cancelado nesta revisão.</p>;
  if (!entry.changedFields) return <p>Os campos alterados não foram registrados nesta revisão.</p>;
  if (entry.changedFields.length === 0) return <p>Nenhum campo do briefing foi alterado nesta revisão.</p>;
  return <div className="space-y-1">
    <p className="font-medium">Campos alterados desde a revisão {entry.revision - 1}</p>
    <ul className="list-disc space-y-1 pl-5">
      {entry.changedFields.map(field => <li key={field}>{changedFieldLabels[field]}</li>)}
    </ul>
  </div>;
}

function BriefingRevisionHistory({ initial, refs, request }: {
  initial: DigisacBriefingHistory | null;
  refs?: ConsultationReference;
  request: DigisacContextRequester;
}) {
  const [history, setHistory] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [expandedRevision, setExpandedRevision] = useState<number | null>(null);
  const detailsPrefix = useId();
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  const loadEarlier = async () => {
    const historyBefore = history?.nextBefore;
    if (!refs || !historyBefore || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError(false);
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(requestTimeout)]);
      const { ok, body } = await request({ ...refs, action: "consult", historyBefore }, signal);
      if (controller.signal.aborted) return;
      const page = digisacBriefingHistorySchema.safeParse(body?.history);
      if (!ok || body?.code !== "BRIEFING_HISTORY" || !page.success) setError(true);
      else setHistory(current => ({
        entries: [...(current?.entries ?? []), ...page.data.entries],
        nextBefore: page.data.nextBefore,
      }));
    } catch {
      if (!controller.signal.aborted) setError(true);
    } finally {
      if (!controller.signal.aborted) {
        pending.current = null;
        setBusy(false);
      }
    }
  };

  return <section aria-label="Histórico de revisões" className="space-y-3 rounded-lg border p-3">
    <h2 className="text-base font-semibold">Histórico de revisões</h2>
    {!history || history.entries.length === 0
      ? <p className="text-sm text-muted-foreground">{history ? "Nenhuma revisão registrada." : "Histórico indisponível."}</p>
      : <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="text-muted-foreground">
            <tr>
              <th scope="col" className="py-2 pr-3 font-medium">Revisão</th>
              <th scope="col" className="py-2 pr-3 font-medium">Data e hora</th>
              <th scope="col" className="py-2 font-medium">Responsável</th>
            </tr>
          </thead>
          <tbody>
            {history.entries.map(item => {
              const expanded = expandedRevision === item.revision;
              const detailsId = detailsPrefix + "-" + item.revision;
              return <Fragment key={item.revision}>
                <tr className="border-t align-top">
                  <th scope="row" className="py-2 pr-3 font-medium">
                    <button type="button" className="rounded-sm underline underline-offset-2 hover:text-primary"
                      aria-label={"Ver alterações da revisão " + item.revision}
                      aria-expanded={expanded} aria-controls={expanded ? detailsId : undefined}
                      onClick={() => setExpandedRevision(expanded ? null : item.revision)}>
                      {item.revision}
                    </button>
                    <span className="block text-xs font-normal text-muted-foreground">{revisionEventLabels[item.event]}</span>
                  </th>
                  <td className="py-2 pr-3">
                    <time dateTime={item.occurredAt}>{briefingSaveTimeFormat.format(new Date(item.occurredAt))}</time>
                  </td>
                  <td className="py-2 break-words">{readBriefingAuthorName(item.authorName) ?? "Autor não identificado"}</td>
                </tr>
                {expanded && <tr className="bg-muted/40">
                  <td colSpan={3} className="rounded-md p-3" id={detailsId}>
                    <RevisionChangeDetails entry={item} />
                  </td>
                </tr>}
              </Fragment>;
            })}
          </tbody>
        </table>
      </div>}
    {error && <p role="alert" className="text-sm text-destructive">Não foi possível carregar as revisões anteriores.</p>}
    {refs && history?.nextBefore && <Button type="button" variant="outline" size="sm" disabled={busy}
      onClick={() => void loadEarlier()}>
      {busy ? "Carregando…" : "Carregar revisões anteriores"}
    </Button>}
  </section>;
}

export function BriefingConsultationResult({ result, refs, onSelect, request = requestDigisacContext }: {
  result: ConsultationResult;
  refs?: ConsultationReference;
  onSelect?: (id: string) => void;
  request?: DigisacContextRequester;
}) {
  switch (result.kind) {
    case "error":
      return <p role="alert" className="text-sm text-destructive">{result.message}</p>;
    case "none":
      return <p role="status" className="text-sm">Nenhum briefing encontrado para este contato.</p>;
    case "multiple":
      return <p role="status" className="text-sm">Mais de um briefing encontrado para este contato. Nenhum foi aberto.</p>;
    case "choices":
      return <section className="space-y-2" aria-label="Briefings do atendimento">
        <h2 className="text-base font-semibold">Escolha o briefing para consultar</h2>
        {result.choices.map(choice => <Button key={choice.id} type="button" variant="outline"
          className="h-auto w-full flex-col items-start whitespace-normal p-3" onClick={() => onSelect?.(choice.id)}>
          <span>{briefingStateLabels[choice.state]} · Revisão {choice.revision}</span>
          <span className="text-xs font-normal text-muted-foreground">
            {briefingSaveTimeFormat.format(new Date(choice.updatedAt))}
          </span>
        </Button>)}
      </section>;
    case "found":
      return <section className="space-y-4" aria-label="Briefing encontrado">
        <div role="status" className="flex flex-wrap justify-between gap-2 rounded-lg border p-3 text-sm">
          <span>Briefing encontrado · {briefingStateLabels[result.briefing.state]}</span>
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className="font-medium">Revisão {result.revision}</span>
            <span className="text-muted-foreground">
              Último salvamento{" "}
              {result.lastSavedAt
                ? <time dateTime={result.lastSavedAt}>{briefingSaveTimeFormat.format(new Date(result.lastSavedAt))}</time>
                : "indisponível"}
              {result.lastSavedBy ? <> por <span className="font-medium">{result.lastSavedBy}</span></>
                : result.lastSavedAt && " · Autor não identificado"}
            </span>
          </div>
        </div>
        <CommercialBriefingPanel value={result.briefing.draft} readOnly />
        <BriefingRevisionHistory initial={result.history} request={request}
          refs={refs && { ...refs, briefingId: result.briefingId ?? refs.briefingId }} />
      </section>;
  }
}

function BriefingConsultation({ refs, request = requestDigisacContext, onBack }: {
  refs: DigisacTicketReference | null;
  request?: DigisacContextRequester;
  onBack?: () => void;
}) {
  const [result, setResult] = useState<ConsultationResult | null>(null);
  const [briefingId, setBriefingId] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!refs) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(requestTimeout)]);
    void consultBriefing({ ...refs, briefingId }, signal, request).then(outcome => {
      if (!controller.signal.aborted) setResult(outcome);
    });
    return () => controller.abort();
  }, [refs, briefingId, attempt, request]);

  const select = (id?: string) => {
    setResult(null);
    setBriefingId(id);
  };

  const Container = onBack ? "section" : "main";
  return <Container className={onBack ? "min-w-0 space-y-4"
    : "mx-auto min-h-screen w-full max-w-xl space-y-4 bg-background p-4 text-foreground"}>
    {onBack && <Button type="button" variant="ghost" className="-ml-2" onClick={onBack}>Voltar ao briefing</Button>}
    <header>
      {onBack ? <h2 className="text-base font-semibold">Consulta · Somente leitura</h2> : <>
        <h1 className="text-xl font-semibold">Briefing Comercial</h1>
        <p className="text-sm text-muted-foreground">Consulta pelo Digisac · Somente leitura</p>
      </>}
    </header>
    {briefingId && <Button type="button" variant="outline" onClick={() => select()}>Voltar à lista</Button>}
    {!refs ? <p role="alert" className="text-sm">{messages.INVALID_CONTEXT}</p>
      : result ? <BriefingConsultationResult result={result} refs={{ ...refs, briefingId }} onSelect={select} request={request} />
        : <p role="status" className="text-sm">Consultando briefing…</p>}
    {result?.kind === "error" && <div className="flex flex-wrap items-center gap-3">
      <Button type="button" variant="outline" onClick={() => {
        setResult(null);
        setAttempt(current => current + 1);
      }}>Tentar novamente</Button>
      {!onBack && <a href="/login" target="_blank" rel="noopener noreferrer" className="text-sm underline">Entrar no EvoluSystem</a>}
    </div>}
  </Container>;
}

function briefingHref(fragment: string, refs: DigisacTicketReference, startNew = false) {
  const params = new URLSearchParams({
    contact_id: refs.contactId,
    ticket_id: refs.ticketId,
  });
  if (startNew) params.set("novo", "1");
  return window.location.pathname + fragment + params.toString();
}

function DiagnosticSessionWindow({ nonce }: { nonce: string }) {
  const [finished, setFinished] = useState(false);
  const [connected] = useState(() => Boolean(window.opener));

  useEffect(() => {
    const opener = window.opener;
    if (!opener) return;
    const controller = new AbortController();
    const origin = window.location.origin;
    const receive = (event: MessageEvent) => {
      if (event.origin !== origin || event.source !== opener ||
          event.data?.type !== requestMessage || event.data?.nonce !== nonce) return;
      const parsed = sessionOperationSchema.safeParse(event.data.operation);
      if (!parsed.success) return;
      window.removeEventListener("message", receive);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(requestTimeout)]);
      void runSessionOperation(parsed.data, signal).then(result => {
        if (controller.signal.aborted) return;
        // The editor receives only a time-limited credential for this attendance.
        opener.postMessage({ type: resultMessage, nonce, result }, origin);
        setFinished(true);
      });
    };
    window.addEventListener("message", receive);
    opener.postMessage({ type: readyMessage, nonce }, origin);
    return () => {
      controller.abort();
      window.removeEventListener("message", receive);
    };
  }, [nonce]);

  return <main className="mx-auto max-w-lg space-y-2 p-4">
    <h1 className="text-lg font-semibold">Briefing Comercial</h1>
    <p role="status" className="text-sm">
      {!connected ? "Volte ao Digisac e reabra o Briefing Comercial pelo atendimento."
        : finished ? "Volte ao painel do Digisac para ver o resultado."
        : "Verificando com a sessão do EvoluSystem…"}
    </p>
  </main>;
}

function useSessionOperation() {
  const [result, setResult] = useState<SessionResult | null>(null);
  const [busy, setBusy] = useState(false);
  const cancel = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    cancel.current?.();
    cancel.current = null;
  }, []);

  const run = useCallback((operation: SessionOperation, usePopup: boolean, token?: string) => {
    cancel.current?.();
    setBusy(true);
    setResult(null);

    const finish = (outcome: SessionResult) => {
      cancel.current?.();
      cancel.current = null;
      setBusy(false);
      setResult(outcome);
    };

    if (!usePopup) {
      const controller = new AbortController();
      cancel.current = () => controller.abort();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(requestTimeout)]);
      void runSessionOperation(operation, signal, token).then(outcome => {
        if (!controller.signal.aborted) finish(outcome);
      });
      return;
    }

    // Open synchronously from the click so Chrome can use the first-party session.
    const nonce = crypto.randomUUID();
    const popupUrl = new URL(window.location.pathname, window.location.origin);
    popupUrl.hash = "sessao=" + nonce;
    const popup = window.open(popupUrl, "_blank", "popup,width=480,height=320");
    if (!popup) {
      finish({ code: "POPUP_BLOCKED" });
      return;
    }

    const receive = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== popup ||
          event.data?.nonce !== nonce) return;
      if (event.data?.type === readyMessage) {
        popup.postMessage({ type: requestMessage, nonce, operation }, window.location.origin);
        return;
      }
      if (event.data?.type !== resultMessage) return;
      const parsed = sessionResultSchema.safeParse(event.data.result);
      if (!parsed.success) finish({ code: "SERVER_UNAVAILABLE" });
      else if ("code" in parsed.data) finish({ code: readErrorCode(parsed.data.code) });
      else if ((operation.operation === "status" && "status" in parsed.data) ||
               (operation.operation === "diagnostic" && "checks" in parsed.data)) finish(parsed.data);
      else finish({ code: "SERVER_UNAVAILABLE" });
    };
    window.addEventListener("message", receive);
    const deadline = window.setTimeout(() => finish({ code: "SERVER_UNAVAILABLE" }), popupTimeout);
    const checkClosed = window.setInterval(() => {
      if (popup.closed) finish({ code: "SERVER_UNAVAILABLE" });
    }, 500);
    cancel.current = () => {
      window.removeEventListener("message", receive);
      window.clearTimeout(deadline);
      window.clearInterval(checkClosed);
      popup.close();
    };
  }, []);
  return { result, busy, run };
}

function TechnicalDetails({ refs, inFrame }: { refs: DigisacContext | null; inFrame: boolean }) {
  const diagnostic = useSessionOperation();
  const checks: ContextDiagnostic | null = diagnostic.result && "checks" in diagnostic.result
    ? diagnostic.result.checks : null;
  const error = diagnostic.result && "code" in diagnostic.result ? messages[diagnostic.result.code] : null;

  return <details className="rounded-lg border bg-card">
    <summary className="cursor-pointer rounded-lg px-4 py-3 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      Detalhes técnicos
    </summary>
    <div className="space-y-3 border-t p-4">
      <p className="text-xs text-muted-foreground">A validação abaixo está disponível para a gerência.</p>
      <p className="text-sm">{inFrame ? "Aberto em iframe" : "Aberto em nova aba"}</p>
      <p role="status" className={refs ? "text-sm text-emerald-600" : "text-sm text-destructive"}>
        {refs ? "Três identificadores recebidos." : "Referências incompletas ou inválidas. Abra pelo menu do atendimento Digisac."}
      </p>
      <Button type="button" variant="outline" className="w-full" disabled={!refs || diagnostic.busy}
        onClick={() => refs && diagnostic.run({ operation: "diagnostic", refs }, inFrame)}>
        {diagnostic.busy ? "Verificando…" : "Validar contexto do atendimento"}
      </Button>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {checks && <div className="space-y-2" aria-label="Resultado do diagnóstico">
        {contextChecks.map(key => <div key={key} className="flex flex-wrap justify-between gap-1 text-xs">
          <span>{labels[key]}</span>
          <span className={checks[key] === true ? "text-emerald-600" : checks[key] === false ? "text-destructive" : "text-muted-foreground"}>
            {checks[key] === true ? "Sim" : checks[key] === false ? "Não" : "Não identificado"}
          </span>
        </div>)}
      </div>}
    </div>
  </details>;
}

export function BriefingStatusActions({ status, refs, onOpenWorkspace, onConsult }: {
  status: DigisacBriefingStatus;
  refs: DigisacTicketReference;
  onOpenWorkspace?: (startNew: boolean) => void;
  onConsult?: () => void;
}) {
  const title = status.hasEditableDraft ? "Rascunho salvo"
    : status.hasBriefing ? "Briefing encontrado" : "Nenhum briefing iniciado";
  const description = status.hasEditableDraft ? "Retome o preenchimento deste atendimento."
    : status.hasBriefing ? "Você pode iniciar um novo rascunho." : "Crie o briefing com o contato e o chamado já preenchidos.";
  const action = status.hasEditableDraft ? "Continuar briefing" : "Criar briefing";

  return <>
    <div role="status" className="space-y-1">
      <h2 className="text-base font-semibold">{title}</h2>
      <p className="text-sm text-muted-foreground">{description}</p>
    </div>
    <div className="grid gap-2">
      {onOpenWorkspace
        ? <Button type="button" className="w-full" onClick={() => onOpenWorkspace(!status.hasEditableDraft)}>{action}</Button>
        : <a href={briefingHref(creationFragment, refs, !status.hasEditableDraft)} target="_blank" rel="noopener noreferrer"
          className={buttonVariants({ className: "w-full" })}>{action}</a>}
      {status.canConsult && (onConsult
        ? <Button type="button" variant="outline" className="w-full" onClick={onConsult}>Consultar briefing</Button>
        : <a href={briefingHref(consultationFragment, refs)} target="_blank" rel="noopener noreferrer"
          className={buttonVariants({ variant: "outline", className: "w-full" })}>Consultar briefing</a>)}
    </div>
  </>;
}

const sidebarErrors: Record<string, string> = {
  UNAUTHENTICATED: "Entre no EvoluSystem para verificar o briefing deste atendimento.",
  FORBIDDEN: "Seu perfil precisa de acesso comercial ao Hub OS.",
  CONTEXT_NOT_VERIFIED: "Confira se este atendimento ainda está aberto no Digisac.",
  POPUP_BLOCKED: messages.POPUP_BLOCKED,
};

type WorkspaceMode = { kind: "edit"; startNew: boolean } | { kind: "consult" };

function BriefingSidebar({ refs, ticketRefs, inFrame }: {
  refs: DigisacContext | null;
  ticketRefs: DigisacTicketReference | null;
  inFrame: boolean;
}) {
  const { busy, result, run } = useSessionOperation();
  const sessionRef = useRef<DigisacEmbedSession | null>(null);
  const [workspace, setWorkspace] = useState<(WorkspaceMode & { actorId: string }) | null>(null);
  const [renewalError, setRenewalError] = useState("");

  const status = result && "status" in result ? result.status : null;
  const code = result && "code" in result ? result.code : null;
  const session = result && "session" in result ? result.session : undefined;

  useEffect(() => {
    if (session) {
      if (workspace && workspace.actorId !== session.actorId) {
        setRenewalError("Reconecte a mesma conta do EvoluSystem que abriu este briefing.");
        return;
      }
      sessionRef.current = session;
      setRenewalError("");
    } else if (workspace && code) {
      setRenewalError(sidebarErrors[code] ?? messages[code]);
    }
  }, [session, workspace, code]);

  useEffect(() => {
    if (ticketRefs) run({ operation: "status", refs: ticketRefs, embedded: inFrame }, false);
  }, [ticketRefs, inFrame, run]);

  const embeddedRequest: DigisacContextRequester = useCallback(async (request, signal) => {
    const current = sessionRef.current;
    const response = current ? await requestEmbeddedDigisacContext(request, signal, current.token)
      : { ok: false, body: { code: "EMBED_SESSION_EXPIRED" } };
    if (!signal.aborted && response.body?.code === "EMBED_SESSION_EXPIRED") {
      setRenewalError("action" in request && request.action === "consult" ? "Reconecte sua sessão do EvoluSystem para consultar o briefing."
        : messages.EMBED_SESSION_EXPIRED);
    }
    return response;
  }, []);
  const useSession = inFrame && (code === "UNAUTHENTICATED" || code === "EMBED_SESSION_EXPIRED");

  const refresh = () => {
    if (!ticketRefs) return;
    run({ operation: "status", refs: ticketRefs, embedded: inFrame }, inFrame && (!sessionRef.current || useSession),
      useSession ? undefined : sessionRef.current?.token);
  };

  const reconnect = () => {
    if (ticketRefs) run({ operation: "status", refs: ticketRefs, embedded: true }, true);
  };

  const openWorkspace = (mode: WorkspaceMode) => {
    const activeSession = session ?? sessionRef.current;
    if (!activeSession) return;
    sessionRef.current = activeSession;
    setWorkspace({ ...mode, actorId: activeSession.actorId });
  };

  const closeWorkspace = () => {
    setWorkspace(null);
    setRenewalError("");
    refresh();
  };

  return <main className="mx-auto min-h-screen w-full min-w-0 max-w-lg space-y-4 bg-background p-4 text-foreground">
    <h1 className="text-lg font-semibold">Briefing Comercial</h1>
    {workspace && ticketRefs ? <>
      {renewalError && <div role="alert" className="space-y-2 rounded-lg border bg-card p-3 text-sm">
        <p>{renewalError}</p>
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={reconnect}>
          {busy ? "Reconectando…" : "Reconectar EvoluSystem"}
        </Button>
        {code === "UNAUTHENTICATED" && <a href="/login" target="_blank" rel="noopener noreferrer"
          className="block underline underline-offset-4">Entrar no EvoluSystem</a>}
      </div>}
      {workspace.kind === "consult"
        ? <BriefingConsultation refs={ticketRefs} request={embeddedRequest} onBack={closeWorkspace} />
        : <DigisacDraftWorkspace refs={ticketRefs} actorId={workspace.actorId} startNew={workspace.startNew}
          embeddedRequest={embeddedRequest} onBack={closeWorkspace} />}
    </> : <section aria-label="Briefing deste atendimento" aria-busy={busy} className="space-y-4 rounded-lg border bg-card p-4">
      {!ticketRefs ? <p role="alert" className="text-sm">Abra o Briefing Comercial dentro de um atendimento no Digisac.</p>
        : status ? <BriefingStatusActions status={status} refs={ticketRefs}
          onOpenWorkspace={inFrame ? startNew => openWorkspace({ kind: "edit", startNew }) : undefined}
          onConsult={inFrame ? () => openWorkspace({ kind: "consult" }) : undefined} />
          : code ? <p role={useSession ? "status" : "alert"} className="text-sm">
            {useSession ? "Use sua sessão do EvoluSystem para verificar o briefing deste atendimento."
              : sidebarErrors[code] ?? "Não foi possível verificar o briefing deste atendimento."}
          </p>
            : <p role="status" className="text-sm text-muted-foreground">Verificando briefing…</p>}
      {ticketRefs && (status || code) && <Button type="button" disabled={busy}
        variant={useSession ? "default" : status ? "ghost" : "outline"}
        className={status ? "h-auto p-0 text-muted-foreground hover:bg-transparent hover:underline" : "w-full"}
        onClick={refresh}>
        {status ? "Atualizar status" : useSession ? "Verificar briefing" : "Tentar novamente"}
      </Button>}
      {code === "UNAUTHENTICATED" && <a href="/login" target="_blank" rel="noopener noreferrer"
        className="block text-sm underline underline-offset-4">Entrar no EvoluSystem</a>}
    </section>}
    <TechnicalDetails refs={refs} inFrame={inFrame} />
  </main>;
}

export default function DigisacContextPilot() {
  const [refs] = useState(() => readDigisacContext(window.location.search));
  const [ticketRefs] = useState(() => readDigisacTicketReference(window.location.search));
  const [creation] = useState(() => {
    if (!window.location.hash.startsWith(creationFragment)) return null;
    const search = window.location.hash.slice(creationFragment.length);
    return { refs: readDigisacTicketReference(search), startNew: new URLSearchParams(search).get("novo") === "1" };
  });
  const [consultation] = useState(() => window.location.hash.startsWith(consultationFragment)
    ? { refs: readDigisacTicketReference(window.location.hash.slice(consultationFragment.length)) }
    : null);
  const inFrame = window.top !== window.self;
  const nonce = /^#sessao=([0-9a-f-]{36})$/.exec(window.location.hash)?.[1];
  if (!inFrame && nonce) return <DiagnosticSessionWindow nonce={nonce} />;
  if (!inFrame && consultation) return <BriefingConsultation refs={consultation.refs} />;
  if (!inFrame && creation) return <DigisacBriefingWorkspace refs={creation.refs} startNew={creation.startNew} />;
  return <BriefingSidebar refs={refs} ticketRefs={ticketRefs} inFrame={inFrame} />;
}
