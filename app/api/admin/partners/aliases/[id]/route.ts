import { parsePartnerInput } from "@/lib/partners/policy";
import { duplicatePartnerResponse, findDuplicatePartnerByName, loadPartnerData, loadSupplierAliasInventory, loadSupplierAliases, partnerJson, requirePartnerManager } from "@/lib/partners/server";
import { supabaseServer } from "@/lib/supabase/server";
import { readSupplierCandidates } from "@/lib/partners/candidate-server";
import { scheduleSupplierAliasNotifications } from "@/lib/notifications/supplier-alias";

const parseId = (value: string) => {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

const readCandidate = async (id: number) => (await readSupplierCandidates([id], AbortSignal.timeout(5000))).get(id) ?? null;

/** FINAL-QA-FIX-01: a one-tap action is about exactly what was on the screen; anything else goes back to the user, nothing is written. */
async function confirmCandidate(id: number, version: unknown, state: "ready" | "unused") {
  let candidate: Awaited<ReturnType<typeof readCandidate>>;
  try { candidate = await readCandidate(id); } catch { return { response: partnerJson({ ok: false, code: "CANDIDATE_UNAVAILABLE" }, 503) }; }
  if (!candidate) return { response: partnerJson({ ok: false, code: "INVALID_STATE" }, 409) };
  if (candidate.state !== state || candidate.version !== version) return { response: partnerJson({ ok: false, code: "CANDIDATE_CHANGED", candidate }, 409) };
  return { candidate };
}

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await requirePartnerManager();
  if (auth.response) return auth.response;
  const id = parseId((await context.params).id);
  if (id === null) return partnerJson({ ok: false, code: "INVALID_ALIAS_ID" }, 400);
  try {
    const [aliases, partnerData] = await Promise.all([loadSupplierAliases(), loadPartnerData()]);
    const alias = aliases.find(row => row.id === id);
    if (!alias) return partnerJson({ ok: false, code: "ALIAS_NOT_FOUND" }, 404);
    // The candidate only adds to the form: when it cannot be read, the form works as before.
    const [inventoryItems, candidate] = await Promise.all([loadSupplierAliasInventory(alias.supplierName), alias.status === "pending" ? readCandidate(id).catch(() => null) : null]);
    scheduleSupplierAliasNotifications(id);
    return partnerJson({ ok: true, alias, partners: partnerData.partners, fundAccounts: partnerData.fundAccounts, partnerSubtypes: partnerData.partnerSubtypes, inventoryItems, candidate });
  } catch (error) {
    console.error("[SUPPLIER_ALIAS_LOAD_FAILED]", error);
    return partnerJson({ ok: false, code: "ALIAS_LOAD_FAILED" }, 500);
  }
}

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await requirePartnerManager();
  if (auth.response || !auth.actor) return auth.response;
  const id = parseId((await context.params).id);
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (id === null || !body || !["create_partner", "link_existing", "ignore", "reopen", "archive"].includes(String(body.action))) {
    return partnerJson({ ok: false, code: "INVALID_BODY" }, 400);
  }
  const action = String(body.action);

  if (action === "archive") {
    if (body.requireUnused === true) {
      const confirmed = await confirmCandidate(id, body.version, "unused");
      if (confirmed.response) return confirmed.response;
    }
    try {
      const { data, error } = await supabaseServer.rpc("business_partner_archive_supplier_alias_v1", {
        p_alias_id: id, p_actor_user_id: auth.actor.id,
      });
      if (error) throw error;
      const result = data as { status?: string };
      if (result.status !== "archived") {
        const status = result.status === "not_found" ? 404 : result.status === "forbidden" ? 403 : result.status === "candidate_in_use" ? 409 : 400;
        return partnerJson({ ok: false, code: String(result.status ?? "ARCHIVE_FAILED").toUpperCase() }, status);
      }
      scheduleSupplierAliasNotifications(id);
      return partnerJson({ ok: true, result });
    } catch (error) {
      console.error("[SUPPLIER_ALIAS_ARCHIVE_FAILED]", error);
      return partnerJson({ ok: false, code: "ALIAS_ARCHIVE_FAILED" }, 500);
    }
  }

  let requested = body.partner;
  if (action === "create_partner" && body.quick === true) {
    // Name, class and payment are the server's own: the payment stays unspecified until somebody sets it.
    const confirmed = await confirmCandidate(id, body.version, "ready");
    if (confirmed.response) return confirmed.response;
    const { name, recommendation } = confirmed.candidate;
    requested = { name, partnerType: recommendation?.partnerType, partnerSubtypeId: recommendation?.subtypeId, paymentMode: "unspecified", isActive: true };
  }
  const partnerInput = action === "create_partner" ? parsePartnerInput(requested) : null;
  if (action === "create_partner" && !partnerInput) return partnerJson({ ok: false, code: "INVALID_PARTNER" }, 400);
  const existingPartnerId = action === "link_existing" ? Number(body.existingPartnerId) : null;
  if (action === "link_existing" && (!Number.isSafeInteger(existingPartnerId) || Number(existingPartnerId) < 1)) return partnerJson({ ok: false, code: "INVALID_PARTNER" }, 400);
  try {
    // 등록대기 → 새 거래처: an existing partner under the same name key must be linked instead.
    if (partnerInput && await findDuplicatePartnerByName(partnerInput.name)) return duplicatePartnerResponse(partnerInput.name);
    const { data, error } = await supabaseServer.rpc("business_partner_review_supplier_alias_v4", {
      p_alias_id: id, p_action: action, p_existing_partner_id: existingPartnerId,
      p_name: partnerInput?.name ?? null, p_partner_type: partnerInput?.partnerType ?? null,
      p_payment_mode: partnerInput?.paymentMode ?? null,
      p_settlement_mode: partnerInput?.settlementMode ?? null,
      p_settlement_rule: partnerInput?.settlementRule ?? null,
      p_settlement_days: partnerInput?.settlementDays ?? null,
      p_default_payment_term_days: partnerInput?.defaultPaymentTermDays ?? null,
      p_default_fund_account_id: partnerInput?.defaultFundAccountId ?? null,
      p_partner_subtype_id: partnerInput?.partnerSubtypeId ?? null,
      p_phone: partnerInput?.phone ?? null, p_contact_name: partnerInput?.contactName ?? null,
      p_memo: partnerInput?.memo ?? null, p_actor_user_id: auth.actor.id,
    });
    if (error) throw error;
    const result = data as { status?: string };
    if (result.status !== "reviewed") {
      if (result.status === "duplicate_name" && partnerInput) return duplicatePartnerResponse(partnerInput.name);
      const status = result.status === "not_found" ? 404 : result.status === "forbidden" ? 403 : result.status === "duplicate_name" ? 409 : 400;
      return partnerJson({ ok: false, code: String(result.status ?? "REVIEW_FAILED").toUpperCase() }, status);
    }
    scheduleSupplierAliasNotifications(id);
    return partnerJson({ ok: true, result });
  } catch (error) {
    console.error("[SUPPLIER_ALIAS_REVIEW_FAILED]", error);
    return partnerJson({ ok: false, code: "ALIAS_REVIEW_FAILED" }, 500);
  }
}
