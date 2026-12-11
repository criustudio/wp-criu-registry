import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";

export const contentScopes = ["content.read", "pages.write", "products.write", "media.write"] as const;
export type ContentScope = typeof contentScopes[number];
export type AccessSite = {
  id: string; url: string; label: string; secret: string;
  status: "pending" | "active" | "suspended";
  scopes: ContentScope[]; generation: number; createdAt: number;
};
export type Grant = { id: string; siteId: string; generation: number; clientId: string; scopes: string[]; active: boolean; approval: "pending" | "approved" | "rejected" | "revoked"; createdAt: number; reviewedAt?: number };
export type Ticket = { hash: string; siteId: string; generation: number; expiresAt: number };
export type LoginFlow = { id: string; clientId: string; redirectUri: string; challenge: string; state?: string; scopes: string[]; expiresAt: number };
export type Code = { hash: string; grantId: string; clientId: string; redirectUri: string; challenge: string; expiresAt: number };
export type StoredToken = { hash: string; grantId: string; clientId: string; kind: "access" | "refresh"; expiresAt: number };
type AccessState = {
  version: 1; sites: AccessSite[]; clients: OAuthClientInformationFull[]; grants: Grant[];
  tickets: Ticket[]; flows: LoginFlow[]; codes: Code[]; tokens: StoredToken[];
  audit: { time: number; siteId: string; actor: string; operation: string; ok: boolean }[];
};
export const opaque = () => randomBytes(32).toString("base64url");
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export class WebAccessStore {
  readonly file: string;
  readonly data: AccessState;
  constructor(stateFile: string) {
    this.file = path.join(path.dirname(stateFile), "web-access-state.json");
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    if (fs.existsSync(this.file)) {
      this.data = JSON.parse(fs.readFileSync(this.file, "utf8")) as AccessState;
      if (this.data.version !== 1 || !["sites", "clients", "grants", "tickets", "flows", "codes", "tokens", "audit"].every(key => Array.isArray(this.data[key as keyof AccessState]))) {
        throw new Error("Estado de accesos web inválido. No se restablece automáticamente.");
      }
    } else {
      this.data = { version: 1, sites: [], clients: [], grants: [], tickets: [], flows: [], codes: [], tokens: [], audit: [] };
    }
    // Existing approved connections remain usable; only new links require review.
    let migrated = false;
    for (const grant of this.data.grants) {
      if (grant.approval === undefined) { grant.approval = grant.active ? "approved" : "revoked"; migrated = true; }
    }
    if (migrated) this.save();
  }
  save() {
    const now = Date.now();
    this.data.tickets = this.data.tickets.filter(item => item.expiresAt > now);
    this.data.flows = this.data.flows.filter(item => item.expiresAt > now);
    this.data.codes = this.data.codes.filter(item => item.expiresAt > now);
    this.data.tokens = this.data.tokens.filter(item => item.expiresAt > now);
    this.data.audit = this.data.audit.slice(-2000);
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(temp, this.file);
  }
  activeSite(id: string) {
    const site = this.data.sites.find(item => item.id === id && item.status === "active");
    if (!site) throw new Error("El acceso a esta web no está habilitado.");
    return site;
  }
  connectableSite(id: string) {
    const site = this.data.sites.find(item => item.id === id && item.status !== "suspended");
    if (!site) throw new Error("Esta web está suspendida o no está registrada.");
    return site;
  }
  authenticatedGrant(id: string) {
    const grant = this.data.grants.find(item => item.id === id);
    if (!grant || !(grant.approval === "pending" || (grant.approval === "approved" && grant.active))) throw new Error("Acceso rechazado o revocado.");
    const site = this.connectableSite(grant.siteId);
    if (site.generation !== grant.generation) throw new Error("Vuelve a conectar tu acceso a esta web.");
    return { grant, site };
  }
  activeGrant(id: string) {
    const { grant, site } = this.authenticatedGrant(id);
    if (grant.approval !== "approved" || site.status !== "active") throw new Error("Conexión autenticada, pendiente de aprobación de Criu. Aún no puedes consultar ni modificar contenido.");
    if (!grant.scopes.every(scope => site.scopes.includes(scope as ContentScope))) throw new Error("Vuelve a conectar tu acceso a esta web.");
    return { grant, site };
  }
  issueTicket(siteId: string) {
    const site = this.connectableSite(siteId);
    const code = opaque();
    this.data.tickets.push({ hash: digest(code), siteId, generation: site.generation, expiresAt: Date.now() + 20 * 60_000 });
    this.save();
    return code;
  }
  record(siteId: string, actor: string, operation: string, ok: boolean) {
    this.data.audit.push({ time: Date.now(), siteId, actor, operation, ok });
    this.save();
  }
}
