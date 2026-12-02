import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyCommercialBriefing, emptyCommercialBriefingItem } from "./commercialBriefingDomain";
import DigisacContextPilot, { BriefingConsultationResult, BriefingStatusActions, RevisionChangeDetails } from "./DigisacContextPilot";

vi.mock("@/lib/supabase", () => ({ supabase: {} }));
afterEach(() => vi.unstubAllGlobals());

function setPage({ hash = "", search = "", embedded = false } = {}) {
  const self = {};
  vi.stubGlobal("window", {
    self,
    top: embedded ? {} : self,
    location: { pathname: "/integracoes/digisac/briefing", hash, search, href: "https://fixture.invalid/" },
  });
}

describe("briefing entry from the Digisac panel", () => {
  it("checks status on opening and keeps validation inside collapsed technical details", () => {
    setPage({ search: "?contact_id=c-1&ticket_id=t-1&user_id=u-1", embedded: true });
    const html = renderToStaticMarkup(<DigisacContextPilot />);
    expect(html).toContain("Verificando briefing…");
    expect(html).toMatch(/<details[^>]*><summary[^>]*>Detalhes técnicos<\/summary>.*Validar contexto do atendimento.*<\/details>/);
    expect(html).not.toContain("Nenhum briefing iniciado");
    expect(html).not.toContain("Salvar briefing");
  });

  it.each([
    [{ hasBriefing: false, hasEditableDraft: false, canConsult: false }, "Nenhum briefing iniciado", "Criar briefing"],
    [{ hasBriefing: true, hasEditableDraft: true, canConsult: false }, "Rascunho salvo", "Continuar briefing"],
    [{ hasBriefing: true, hasEditableDraft: false, canConsult: true }, "Briefing encontrado", "Criar briefing"],
    [{ hasBriefing: true, hasEditableDraft: true, canConsult: true }, "Rascunho salvo", "Continuar briefing"],
  ] as const)("shows the matching primary action and independent optional consultation for %j", (status, title, action) => {
    setPage({ embedded: true });
    const html = renderToStaticMarkup(<BriefingStatusActions status={status} refs={{ contactId: "c-1", ticketId: "t-1" }} />);
    expect(html).toContain(title);
    expect(html).toContain(action);
    expect(html).toContain('href="/integracoes/digisac/briefing#criar?contact_id=c-1&amp;ticket_id=t-1'
      + (status.hasEditableDraft ? "" : "&amp;novo=1") + '" target="_blank" rel="noopener noreferrer"');
    expect(html.includes("Consultar briefing")).toBe(status.canConsult);
  });

  it("only opens the creation route in a top-level tab", () => {
    const hash = "#criar?contact_id=c-1&ticket_id=t-1";
    setPage({ hash, embedded: true });
    expect(renderToStaticMarkup(<DigisacContextPilot />)).not.toContain("Verificando sessão do EvoluSystem");
    setPage({ hash });
    expect(renderToStaticMarkup(<DigisacContextPilot />)).toContain("Verificando sessão do EvoluSystem");
  });

  it.each([false, true])("opens creation and resumption within the sidebar (draft=%s)", hasEditableDraft => {
    setPage({ embedded: true });
    const html = renderToStaticMarkup(<BriefingStatusActions status={{
      hasBriefing: hasEditableDraft, hasEditableDraft, canConsult: false,
    }} refs={{ contactId: "c-1", ticketId: "t-1" }} onOpenWorkspace={() => undefined} />);
    expect(html).toMatch(new RegExp("<button[^>]*>" + (hasEditableDraft ? "Continuar briefing" : "Criar briefing") + "</button>"));
    expect(html).not.toContain("target=");
    expect(html).not.toContain("#criar?");
  });

  it("opens managerial consultation as a button within the sidebar", () => {
    setPage({ embedded: true });
    const html = renderToStaticMarkup(<BriefingStatusActions status={{
      hasBriefing: true, hasEditableDraft: false, canConsult: true,
    }} refs={{ contactId: "c-1", ticketId: "t-1" }}
      onOpenWorkspace={() => undefined} onConsult={() => undefined} />);
    expect(html).toMatch(/<button[^>]*>Consultar briefing<\/button>/);
    expect(html).not.toContain("target=");
    expect(html).not.toContain("#consultar?");
  });
});

describe("consultation opened from Digisac", () => {
  it("renders the single briefing with inactive fields and no editing actions", () => {
    const draft = {
      ...emptyCommercialBriefing(),
      clientName: "Cliente de teste",
      items: [{
        ...emptyCommercialBriefingItem("10000000-0000-4000-8000-000000000001"),
        name: "Item de teste",
      }],
    };
    const html = renderToStaticMarkup(<BriefingConsultationResult result={{
      kind: "found", briefing: { state: "draft", draft }, revision: 2, lastSavedAt: "2026-11-27T01:05:09+00:00",
      lastSavedBy: "Consultora de Teste",
      history: {
        entries: [
          { revision: 2, occurredAt: "2026-11-27T01:05:09+00:00", event: "SAVED", authorName: "Consultora de Teste" },
          { revision: 1, occurredAt: "2026-11-26T20:00:09+00:00", event: "CREATED", authorName: "private@example.invalid" },
        ], nextBefore: null,
      },
    }} />);
    expect(html).toContain('aria-label="Briefing encontrado"');
    expect(html).toContain("Revisão 2");
    expect(html).toContain("Último salvamento");
    expect(html).toContain('<time dateTime="2026-11-27T01:05:09+00:00">26/11/2026, 22:05</time>');
    expect(html).toContain("Consultora de Teste");
    expect(html).toContain('aria-label="Histórico de revisões"');
    expect(html).toContain('aria-label="Ver alterações da revisão 2"');
    expect(html).toContain("Autor não identificado");
    expect(html).toContain("26/11/2026, 17:00");
    expect(html).not.toContain("private@example.invalid");
    expect(html).toContain("Cliente de teste");
    expect(html).toContain("Item de teste");
    const fields = html.match(/<(?:input|textarea|select)\b[^>]*>/g) ?? [];
    expect(fields.length).toBeGreaterThan(0);
    expect(fields.every(field => field.includes('disabled=""'))).toBe(true);
    expect(html).not.toMatch(/Adicionar item|Remover item|Salvar|Cancelar negociação/);
  });

  it.each([
    ["none", "Nenhum briefing encontrado"],
    ["multiple", "Mais de um briefing encontrado"],
  ] as const)("shows a message and no record in the %s case", (kind, message) => {
    const html = renderToStaticMarkup(<BriefingConsultationResult result={{ kind }} />);
    expect(html).toContain(message);
    expect(html).not.toMatch(/aria-label="Briefing encontrado"|<input|<button/);
  });
});

describe("changes shown for a revision", () => {
  const saved = {
    revision: 3, occurredAt: "2026-11-27T01:05:09+00:00", event: "SAVED" as const, authorName: null,
  };

  it("shows the previous revision and only the changed field labels", () => {
    const html = renderToStaticMarkup(<RevisionChangeDetails entry={{
      ...saved, changedFields: ["artInstructions", "item.quantity"],
    }} />);
    expect(html).toContain("Campos alterados desde a revisão 2");
    expect(html).toContain("Orientações internas para Arte");
    expect(html).toContain("Quantidade de item");
    expect(html).not.toContain("item.quantity");
  });

  it("does not infer changes for older saves with metadata only", () => {
    const html = renderToStaticMarkup(<RevisionChangeDetails entry={{ ...saved, changedFields: null }} />);
    expect(html).toContain("Os campos alterados não foram registrados nesta revisão.");
  });
});
