import type { Express, Response } from "express";
import express from "express";
import type { OAuthServerProvider, AuthorizationParams } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { OAuthClientInformationFull, OAuthTokens, OAuthTokenRevocationRequest } from "@modelcontextprotocol/sdk/shared/auth.js";
import { InvalidGrantError, InvalidTokenError, InvalidScopeError, InvalidTargetError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { parseCookies } from "../lib/auth.js";
import { WebAccessStore, contentScopes, digest, opaque, type Grant } from "./store.js";

export function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
}
export function page(res: Response, title: string, body: string, oauthRedirect?: URL) {
  // Chromium applies form-action to the POST's OAuth redirect as well. Permit
  // only this flow's registered destination, retaining self-only forms elsewhere.
  const formAction = `'self'${oauthRedirect ? ` ${oauthRedirect.origin}` : ""}`;
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'` });
  res.type("html").send(`<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title><style>body{font:16px system-ui;max-width:760px;margin:50px auto;padding:20px;color:#17322d;background:#f5f7f6}section{background:white;padding:24px;margin:16px 0;border-radius:16px;border:1px solid #dce4e0}input,button{font:inherit;padding:12px;max-width:100%;box-sizing:border-box;margin:8px 0}input[type=text],input[type=password]{width:100%}button{background:#173f35;color:white;border:0;border-radius:8px;cursor:pointer}label{display:block}code{overflow-wrap:anywhere}</style><h1>${escapeHtml(title)}</h1>${body}</html>`);
}

export class WebAccessOAuth implements OAuthServerProvider {
  readonly clientsStore: OAuthRegisteredClientsStore;
  readonly resource: URL;
  constructor(readonly store: WebAccessStore, readonly origin: string) {
    this.resource = new URL("/web-access/mcp", origin);
    this.clientsStore = {
      getClient: id => store.data.clients.find(client => client.client_id === id),
      registerClient: client => {
        const registered = { ...client, client_id: opaque(), client_id_issued_at: Math.floor(Date.now() / 1000) };
        store.data.clients.push(registered);
        store.save();
        return registered;
      },
    };
  }
  private target(resource?: URL) {
    if (resource && resource.href !== this.resource.href) throw new InvalidTargetError("Recurso MCP incorrecto.");
  }
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response) {
    this.target(params.resource);
    const scopes = params.scopes?.length ? params.scopes : [...contentScopes];
    if (!scopes.every(scope => contentScopes.includes(scope as typeof contentScopes[number]))) throw new InvalidScopeError("Permiso desconocido.");
    const id = opaque();
    this.store.data.flows.push({ id, clientId: client.client_id, redirectUri: params.redirectUri, challenge: params.codeChallenge, state: params.state, scopes, expiresAt: Date.now() + 10 * 60_000 });
    this.store.save();
    res.cookie("criu_web_flow", id, { httpOnly: true, secure: this.origin.startsWith("https:"), sameSite: "lax", path: "/web-access/login", maxAge: 600_000 });
    const destination = new URL(params.redirectUri);
    page(res, "Conectar tu web", `<section><p>La aplicación <strong>${escapeHtml(client.client_name ?? "MCP")}</strong> solicita vincular una web.</p><p>Destino de conexión: <code>${escapeHtml(destination.origin)}</code>.</p><p>Copia un código desde <strong>WordPress → Tailorpress → Crear acceso</strong>. Completarás la autenticación y tu solicitud quedará <strong>pendiente de aprobación de Criu</strong>. Podrás consultar o editar contenido cuando Criu la habilite.</p><form method="post" action="/web-access/login"><input type="hidden" name="flow" value="${id}"><label>Código de conexión<input type="password" name="code" required autocomplete="off"></label><button>Vincular y solicitar acceso</button></form></section>`, destination);
  }
  registerLogin(app: Express) {
    app.post("/web-access/login", express.urlencoded({ extended: false, limit: "8kb" }), (req, res) => {
      const flowId = String(req.body?.flow ?? "");
      if (parseCookies(req.headers.cookie).criu_web_flow !== flowId) { res.status(400); page(res, "Conexión vencida", "<p>Inicia la conexión nuevamente desde tu aplicación.</p>"); return; }
      const flow = this.store.data.flows.find(item => item.id === flowId && item.expiresAt > Date.now());
      const ticketHash = digest(String(req.body?.code ?? "").trim());
      const ticket = this.store.data.tickets.find(item => item.hash === ticketHash && item.expiresAt > Date.now());
      try {
        if (!flow) throw new Error("La ventana de vinculación venció o ya se utilizó. Cierra esta ventana y pulsa Conectar de nuevo en ChatGPT o Codex; después usa un código nuevo de WordPress.");
        if (!ticket) throw new Error("Código incorrecto, usado o vencido. Crea uno nuevo desde WordPress.");
        const site = this.store.connectableSite(ticket.siteId);
        if (ticket.generation !== site.generation) throw new Error("Crea un código nuevo desde WordPress.");
        const scopes = flow.scopes.filter(scope => site.scopes.includes(scope as typeof contentScopes[number]));
        if (!scopes.includes("content.read")) throw new Error("Falta habilitar la lectura de contenido.");
        const grant: Grant = { id: opaque(), siteId: site.id, generation: site.generation, clientId: flow.clientId, scopes, active: false, approval: "pending", createdAt: Date.now() };
        const code = opaque();
        this.store.data.grants.push(grant);
        this.store.data.codes.push({ hash: digest(code), grantId: grant.id, clientId: flow.clientId, redirectUri: flow.redirectUri, challenge: flow.challenge, expiresAt: Date.now() + 60_000 });
        this.store.data.flows = this.store.data.flows.filter(item => item.id !== flowId);
        this.store.data.tickets = this.store.data.tickets.filter(item => item.hash !== ticketHash);
        this.store.save();
        const redirect = new URL(flow.redirectUri);
        redirect.searchParams.set("code", code);
        if (flow.state !== undefined) redirect.searchParams.set("state", flow.state);
        res.set("Cache-Control", "no-store").redirect(redirect.href);
      } catch (error) {
        res.status(400); page(res, "No se pudo conectar", `<p>${escapeHtml((error as Error).message)}</p><p>Vuelve a iniciar la conexión desde tu aplicación.</p>`);
      }
    });
  }
  private code(clientId: string, code: string) {
    const record = this.store.data.codes.find(item => item.hash === digest(code) && item.clientId === clientId && item.expiresAt > Date.now());
    if (!record) throw new InvalidGrantError("Código usado o vencido.");
    this.store.authenticatedGrant(record.grantId);
    return record;
  }
  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string) { return this.code(client.client_id, code).challenge; }
  private tokens(grant: Grant): OAuthTokens {
    const access = opaque(), refresh = opaque();
    const now = Date.now();
    this.store.data.tokens.push(
      { hash: digest(access), grantId: grant.id, clientId: grant.clientId, kind: "access", expiresAt: now + 3600_000 },
      { hash: digest(refresh), grantId: grant.id, clientId: grant.clientId, kind: "refresh", expiresAt: now + 30 * 86400_000 },
    );
    this.store.save();
    return { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 3600, scope: grant.scopes.join(" ") };
  }
  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, _verifier?: string, redirectUri?: string, resource?: URL) {
    this.target(resource);
    const record = this.code(client.client_id, code);
    if (redirectUri !== record.redirectUri) throw new InvalidGrantError("El destino no coincide.");
    const { grant } = this.store.authenticatedGrant(record.grantId);
    this.store.data.codes = this.store.data.codes.filter(item => item !== record);
    return this.tokens(grant);
  }
  async exchangeRefreshToken(client: OAuthClientInformationFull, raw: string, scopes?: string[], resource?: URL) {
    this.target(resource);
    const record = this.store.data.tokens.find(item => item.hash === digest(raw) && item.clientId === client.client_id && item.kind === "refresh" && item.expiresAt > Date.now());
    if (!record) throw new InvalidGrantError("Vuelve a conectar tu web.");
    const { grant } = this.store.authenticatedGrant(record.grantId);
    // Clients may repeat the original scopes after the administrator narrows
    // approval. Renew only the approved scopes; never restore discarded ones.
    if (scopes && (!scopes.every(scope => contentScopes.includes(scope as typeof contentScopes[number])) || !grant.scopes.every(scope => scopes.includes(scope)))) throw new InvalidScopeError("Vuelve a autorizar para cambiar permisos.");
    this.store.data.tokens = this.store.data.tokens.filter(item => item.grantId !== grant.id);
    return this.tokens(grant);
  }
  async verifyAccessToken(raw: string) {
    const record = this.store.data.tokens.find(item => item.hash === digest(raw) && item.kind === "access" && item.expiresAt > Date.now());
    if (!record) throw new InvalidTokenError("Acceso vencido o inválido.");
    try {
      const { grant } = this.store.authenticatedGrant(record.grantId);
      return { token: raw, clientId: record.clientId, scopes: grant.scopes, expiresAt: Math.floor(record.expiresAt / 1000), resource: this.resource, extra: { grantId: grant.id, siteId: grant.siteId } };
    } catch { throw new InvalidTokenError("El acceso a esta web fue suspendido o revocado."); }
  }
  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest) {
    const record = this.store.data.tokens.find(item => item.hash === digest(request.token) && item.clientId === client.client_id);
    if (record) {
      const grant = this.store.data.grants.find(item => item.id === record.grantId);
      if (grant) { grant.active = false; grant.approval = "revoked"; }
      this.store.data.tokens = this.store.data.tokens.filter(item => item.grantId !== record.grantId);
      this.store.save();
    }
  }
}
