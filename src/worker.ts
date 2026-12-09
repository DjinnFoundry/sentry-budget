/**
 * Adaptador de Cloudflare Workers: contadores en la Cache API, envío en
 * `waitUntil`.
 *
 * La Cache API persiste entre isolates pero es **de cada colo**, así que el
 * techo real es `perDay` por colo y no `perDay` global. Es un límite de verdad
 * y no cuesta nada. Un contador exacto exigiría D1, y escribir en D1 desde el
 * camino del error es justo lo que falla cuando D1 es el problema.
 *
 * Nunca lanza y nunca retrasa la respuesta: el POST va en `ctx.waitUntil`.
 */

import {
  WORKER_LIMITS,
  decide,
  fingerprint,
  isKnownNoise,
  utcDay,
  type DropReason,
  type EventLike,
  type Limits,
} from './index.js';

/** Lo que se usa de la Cache API, para poder probarlo sin un colo. */
export interface CacheLike {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

export interface WorkerReporterOptions {
  /** DSN del proyecto. Sin él no se manda nada: eso quiere `dev` y los tests. */
  dsn: string | undefined;
  /** Nombre del producto. Va al origen de las claves y al `logger` de Sentry. */
  name: string;
  environment?: string | undefined;
  release?: string | undefined;
  limits?: Limits;
  /** `null` para no contar. Por defecto, `caches.default` si existe. */
  cache?: CacheLike | null;
  now?: () => number;
  fetchImpl?: typeof fetch;
}

export interface WorkerReportContext {
  ctx?: { waitUntil?: (promise: Promise<unknown>) => void } | undefined;
  request?: { url: string; method: string } | undefined;
}

export type WorkerReportResult =
  | { sent: true }
  | { sent: false; reason: DropReason | 'no_dsn' | 'invalid_dsn' };

const DAY_SECONDS = 86_400;

function defaultCache(): CacheLike | null {
  if (typeof caches === 'undefined') return null;
  return (caches as unknown as { default?: CacheLike }).default ?? null;
}

/**
 * Un contador de la Cache API. `used` es `null` si no se pudo leer: entonces
 * cuenta como cero para decidir y no se escribe, para no pisar un valor que
 * existe pero no se ha podido ver. Ante la duda deja pasar, porque perder
 * visibilidad es peor que pasarse un evento.
 */
interface Slot {
  request: Request;
  used: number | null;
}

async function readSlot(cache: CacheLike, origin: string, key: string): Promise<Slot> {
  const request = new Request(`${origin}/${encodeURIComponent(key)}`);
  try {
    const hit = await cache.match(request);
    return { request, used: hit ? Number(await hit.text()) || 0 : 0 };
  } catch {
    return { request, used: null };
  }
}

async function bump(cache: CacheLike, { request, used }: Slot): Promise<void> {
  if (used === null) return;
  try {
    await cache.put(
      request,
      new Response(String(used + 1), { headers: { 'Cache-Control': `max-age=${DAY_SECONDS}` } }),
    );
  } catch {
    /* si no se puede contar, se reporta igual */
  }
}

interface Envelope {
  endpoint: string;
  body: string;
  headers: Record<string, string>;
}

function buildEnvelope(
  dsn: string,
  event: EventLike,
  options: WorkerReporterOptions,
  context: WorkerReportContext,
  nowMs: number,
): Envelope {
  const url = new URL(dsn);
  const projectId = url.pathname.replace(/^\/+/, '');
  if (!projectId || !url.username) throw new Error('DSN sin proyecto o sin clave');
  const eventId = crypto.randomUUID().replace(/-/g, '');

  const payload = {
    event_id: eventId,
    timestamp: nowMs / 1000,
    platform: 'javascript',
    level: 'error',
    logger: options.name,
    server_name: options.name,
    environment: options.environment ?? 'production',
    ...(options.release ? { release: options.release } : {}),
    exception: {
      values: [
        {
          type: event.type ?? 'Error',
          value: event.message ?? 'unknown',
          ...(event.stack
            ? { stacktrace: { frames: [{ filename: event.stack.slice(0, 2000) }] } }
            : {}),
        },
      ],
    },
    ...(context.request
      ? { request: { url: context.request.url, method: context.request.method } }
      : {}),
  };

  const header = JSON.stringify({
    event_id: eventId,
    sent_at: new Date(nowMs).toISOString(),
    dsn,
  });
  return {
    endpoint: `${url.protocol}//${url.host}/api/${projectId}/envelope/`,
    body: `${header}\n${JSON.stringify({ type: 'event' })}\n${JSON.stringify(payload)}\n`,
    headers: {
      'Content-Type': 'application/x-sentry-envelope',
      'X-Sentry-Auth': `Sentry sentry_version=7, sentry_key=${url.username}, sentry_client=djinnfoundry-sentry-budget/1.0.0`,
    },
  };
}

/** Pasa un `Error` (o lo que sea) a lo que entiende la política. */
export function fromError(error: unknown): EventLike {
  if (error instanceof Error) {
    return { type: error.name || 'Error', message: error.message, stack: error.stack };
  }
  if (error && typeof error === 'object') {
    const value = error as { name?: string; message?: string; stack?: string };
    return {
      type: value.name ?? 'Error',
      message: value.message ?? String(error),
      stack: value.stack,
    };
  }
  return { type: 'Error', message: String(error) };
}

/**
 * Crea el reportero del Worker.
 *
 * `perLoad` no aplica aquí —un isolate no es una carga de página— así que el
 * tope por isolate se cuenta igual en memoria: corta un bucle dentro de una
 * misma invocación sin esperar a la caché.
 *
 * La Cache API no tiene compare-and-set: leer, decidir y sumar son tres pasos.
 * Por eso los reportes de un isolate pasan esos pasos de uno en uno, en cola, y
 * los tres topes son exactos dentro del isolate; sin ella, cincuenta reportes
 * simultáneos leerían el mismo contador y saldrían todos. Entre isolates del mismo colo la carrera sigue —dos pueden leer
 * el mismo valor a la vez—, pero cada uno manda como mucho `perLoad`, así que lo
 * que se escapa está acotado por el número de isolates que reciben a la vez y
 * no por el tamaño de la ráfaga. El envío va fuera de la cola.
 */
export function createWorkerReporter(options: WorkerReporterOptions) {
  const limits = options.limits ?? WORKER_LIMITS;
  const now = options.now ?? Date.now;
  const cache = options.cache !== undefined ? options.cache : defaultCache();
  const origin = `https://sentry-budget.${options.name}.internal`;
  let sentThisIsolate = 0;
  let turn: Promise<unknown> = Promise.resolve();

  /** Corre `step` cuando acaba el anterior. Si uno lanza, la cola sigue. */
  function inTurn<T>(step: () => Promise<T>): Promise<T> {
    const run = turn.then(step);
    turn = run.catch(() => undefined);
    return run;
  }

  /** Decide y cuenta. Devuelve el envelope si sale, o por qué no. */
  async function admit(
    dsn: string,
    event: EventLike,
    context: WorkerReportContext,
  ): Promise<Envelope | WorkerReportResult> {
    // La parte pura decide el ruido y el tope por isolate sin tocar la caché;
    // los contadores de día e issue son asíncronos y van después.
    const local = decide({ event, counters: null, sentThisLoad: sentThisIsolate, limits });
    if (!local.send) return { sent: false, reason: local.reason };

    const nowMs = now();
    let envelope: Envelope;
    try {
      envelope = buildEnvelope(dsn, event, options, context, nowMs);
    } catch {
      return { sent: false, reason: 'invalid_dsn' };
    }

    if (cache) {
      // Se lee todo, decide la política pura (issue antes que día) y solo se
      // suma si el evento sale: una copia rechazada no gasta el día de nadie.
      const day = utcDay(nowMs);
      const issue = fingerprint(event);
      const [total, perIssue] = await Promise.all([
        readSlot(cache, origin, `day:${day}`),
        readSlot(cache, origin, `issue:${day}:${issue}`),
      ]);
      const verdict = decide({
        event,
        counters: { day, total: total.used ?? 0, issues: { [issue]: perIssue.used ?? 0 } },
        sentThisLoad: sentThisIsolate,
        limits,
      });
      if (!verdict.send) return { sent: false, reason: verdict.reason };
      await Promise.all([bump(cache, total), bump(cache, perIssue)]);
    }

    sentThisIsolate += 1;
    return envelope;
  }

  return async function report(
    error: unknown,
    context: WorkerReportContext = {},
  ): Promise<WorkerReportResult> {
    const { dsn } = options;
    if (!dsn) return { sent: false, reason: 'no_dsn' };
    const event = fromError(error);

    const admitted = await inTurn(() => admit(dsn, event, context));
    if ('sent' in admitted) return admitted;

    const send = (options.fetchImpl ?? fetch)(admitted.endpoint, {
      method: 'POST',
      headers: admitted.headers,
      body: admitted.body,
    }).catch(() => undefined);

    if (context.ctx?.waitUntil) context.ctx.waitUntil(send);
    else await send;

    return { sent: true };
  };
}

export { isKnownNoise };
