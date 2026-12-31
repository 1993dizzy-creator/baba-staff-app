export type ConnectionInventory = {
  id: number;
  active: boolean;
  unit: string;
  pack: number | null;
  packUnit: string | null;
};

export const connectionInventory = (id: number, unit: string | null, active: boolean, pack: number | null, packUnit: string | null): ConnectionInventory =>
  ({ id, unit: unit ?? "", active, pack, packUnit });

export type DirectConnectionBasis = {
  multiplier: number;
  sourceQuantity: number | null;
  sourceUnit: string | null;
  pack: number | null;
  packUnit: string | null;
};

export type ConnectionEdit = {
  action: "edit";
  productId: number;
  posItemId: string;
  code: string;
  mappingId: number;
  version: number;
  oldItem: ConnectionInventory;
  newItem: ConnectionInventory;
  quantity: string;
  unit: string;
} & ({ kind: "direct"; basis: DirectConnectionBasis }
  | { kind: "keg"; kegId: number; kegRevision: string; basis: { quantity: number; unit: string } });

export type ConnectionDisable = {
  action: "disable";
  kind: "keg";
  productId: number;
  kegId: number;
  kegRevision: string;
  mappingId: number | null;
  version: number | null;
};

export type ConnectionRequest = (ConnectionEdit | ConnectionDisable) & { requestId: string; confirmed: true };
export type ConnectionResult = { changed: boolean; version?: number; kegRevision?: string; disabled?: boolean };

const endpoint = "/api/admin/pos/menu-connection";
export async function sendConnection(request: ConnectionRequest): Promise<ConnectionResult> {
  const { fetchInventoryApi } = await import("../inventory/client-auth");
  const response = await fetchInventoryApi(endpoint, {
    method: "POST", body: JSON.stringify(request), headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(8000),
  });
  const body = await response.json();
  if (!response.ok || body.ok !== true || typeof body.result?.changed !== "boolean") {
    throw new ConnectionWriteError(response.status, body.code);
  }
  return body.result;
}

export class ConnectionWriteError extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super(code || "POS_CONNECTION_RETRY");
  }
}
