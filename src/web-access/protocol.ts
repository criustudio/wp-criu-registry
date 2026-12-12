import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { WordPressRequestError } from "./network.js";

type Receipt = { at: number; state: "in_flight" | "uncertain" | "completed"; result?: unknown };
type HostState = { nextAt: number; pausedUntil: number };
type State = { version: 1; hosts: Record<string, HostState>; receipts: Record<string, Receipt> };
type Operation = { siteId: string; generation: number; url: string; name: string; args: unknown; write: boolean; imageHash?: string; authorize: () => void; send: () => Promise<unknown> };

export class OperationBlocked extends Error {
  constructor(message: string, readonly code: string, readonly retryAt?: number, readonly sent = false) { super(message); }
}
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
function receiptResult(result: unknown) {
  if (!result || typeof result !== "object") return {};
  // Receipts retain identifiers, not page content, image bytes or request payloads.
  return Object.fromEntries(Object.entries(result).filter(([key, value]) => ["id", "url", "version", "parent_id", "alt_text"].includes(key) && (typeof value === "number" || typeof value === "string" && value.length <= 4096)));
}

export class OperationProtocol {
  readonly file: string;
  private readonly data: State;
  private readonly lanes = new Map<string, { tail: Promise<void>; pending: number }>();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly intervalMs: number;
  private readonly maxWaitMs: number;
  constructor(stateFile: string, options: { intervalMs?: number; maxWaitMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> } = {}) {
    this.file = path.join(path.dirname(stateFile), "web-access-operations.json");
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.intervalMs = options.intervalMs ?? 12000;
    this.maxWaitMs = options.maxWaitMs ?? 20000;
    this.data = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, "utf8")) : { version: 1, hosts: {}, receipts: {} };
    if (this.data.version !== 1 || !this.data.hosts || !this.data.receipts) throw new Error("Estado del protocolo inválido; no se restablece automáticamente.");
    // A process restart cannot prove whether WordPress applied an in-flight write.
    for (const receipt of Object.values(this.data.receipts)) if (receipt.state === "in_flight") receipt.state = "uncertain";
    this.save();
  }
  private save() {
    const completed = Object.entries(this.data.receipts).filter(([, r]) => r.state === "completed").sort((a, b) => a[1].at - b[1].at);
    for (const [key, r] of completed) if (r.at < this.now() - 7 * 86400000 || Object.keys(this.data.receipts).length > 2000) delete this.data.receipts[key];
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(this.data), { mode: 0o600 }); fs.renameSync(temp, this.file);
  }
  status(url: string) {
    const host = this.data.hosts[new URL(url).host];
    const until = host?.pausedUntil ?? 0;
    return { state: until > this.now() ? "paused" : "ready", retry_at: until > this.now() ? new Date(until).toISOString() : null, retry_after_seconds: Math.max(0, Math.ceil((until - this.now()) / 1000)), minimum_interval_seconds: this.intervalMs / 1000, automatic_write_retries: false };
  }
  pause(url: string, milliseconds: number) {
    const key = new URL(url).host;
    const host = this.data.hosts[key] ??= { nextAt: 0, pausedUntil: 0 };
    host.pausedUntil = Math.max(host.pausedUntil, this.now() + milliseconds); this.save();
  }
  async run(operation: Operation): Promise<unknown> {
    operation.authorize();
    const hostKey = new URL(operation.url).host;
    const lane = this.lanes.get(hostKey) ?? { tail: Promise.resolve(), pending: 0 };
    this.lanes.set(hostKey, lane);
    if (lane.pending >= 2) throw new OperationBlocked("Hay operaciones en curso. Esta solicitud no se envió. Espera a que terminen antes de continuar.", "queue_full");
    const previous = lane.tail;
    let release!: () => void;
    lane.tail = new Promise<void>(resolve => { release = resolve; }); lane.pending++;
    const queuedAt = this.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([previous, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new OperationBlocked("La cola sigue ocupada. Esta solicitud no se envió; consulta el estado antes de continuar.", "queue_wait")), this.maxWaitMs); })]);
      clearTimeout(timer);
      operation.authorize();
      const host = this.data.hosts[hostKey] ??= { nextAt: 0, pausedUntil: 0 };
      if (host.pausedUntil > this.now()) throw new OperationBlocked("El alojamiento pidió una pausa. No se envió esta operación. Espera hasta retry_at; no generes otro código ni repitas subidas.", "hosting_cooldown", host.pausedUntil);
      const receiptKey = createHash("sha256").update(`${operation.siteId}:${operation.generation}:${operation.name}:${operation.imageHash ?? canonical(operation.args)}`).digest("hex");
      if (operation.write) {
        const receipt = this.data.receipts[receiptKey];
        if (receipt?.state === "completed") return { ...(receipt.result as object), _tailorpress: { reused: true, message: "Esta operación ya se completó. Se devuelve su resultado anterior sin repetirla; consulta el objeto para conocer su estado actual." } };
        if (receipt) throw new OperationBlocked("No se puede confirmar el resultado de un intento anterior. No se repite la escritura: consulta la biblioteca o el objeto y verifica qué se guardó.", "outcome_unknown");
        if (Object.keys(this.data.receipts).length >= 2000) throw new OperationBlocked("El registro de operaciones requiere revisión administrativa. No se envió la escritura.", "receipt_capacity");
      }
      const delay = Math.max(0, host.nextAt - this.now());
      if (delay + this.now() - queuedAt > this.maxWaitMs) throw new OperationBlocked("Espera antes de continuar. Esta operación no se envió.", "request_spacing", host.nextAt);
      if (delay) await this.sleep(delay);
      // Permissions may have been revoked while waiting for another operation.
      operation.authorize();
      if (operation.write) this.data.receipts[receiptKey] = { at: this.now(), state: "in_flight" };
      host.nextAt = this.now() + this.intervalMs; this.save();
      try {
        const result = await operation.send();
        if (operation.write) this.data.receipts[receiptKey] = { at: this.now(), state: "completed", result: receiptResult(result) };
        return result;
      } catch (error) {
        const response = error instanceof WordPressRequestError ? error : undefined;
        const rejected = response?.status !== undefined && response.status >= 400 && response.status < 500 && response.status !== 408;
        if (operation.write) {
          if (rejected) delete this.data.receipts[receiptKey];
          else this.data.receipts[receiptKey] = { at: this.now(), state: "uncertain" };
        }
        if (response?.status === 429 || (response?.status === 503 && response.retryAfterMs !== undefined)) {
          host.pausedUntil = Math.max(host.pausedUntil, this.now() + Math.max(response.retryAfterMs ?? 900000, 60000));
          throw new OperationBlocked("El alojamiento pidió una pausa. Tailorpress detuvo los envíos hasta retry_at. No repitas la operación durante la pausa.", "hosting_cooldown", host.pausedUntil, true);
        }
        if (operation.write && !rejected) throw new OperationBlocked("La respuesta no permite confirmar si el cambio se guardó. No se repetirá automáticamente. Consulta primero el objeto o la biblioteca.", "outcome_unknown", undefined, true);
        throw error;
      } finally {
        host.nextAt = this.now() + this.intervalMs; this.save();
      }
    } finally {
      clearTimeout(timer);
      // A timed-out waiter must not let a new request overtake an unfinished predecessor.
      void previous.finally(() => { lane.pending--; release(); });
    }
  }
}
