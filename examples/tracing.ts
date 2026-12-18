/**
 * Datadog tracing for an Express / routing-controllers / TypeDI API (e.g. mechflow-api).
 *
 * Route numbers need nothing beyond dd-trace: its Express integration names every request span
 * `express.request` with the resource `GET /tickets/:id`.
 *
 * Numbers above service methods need method-level spans. `@Traced()` below wraps every method of a
 * class in a *measured* span named `app.method` with the resource `ClassName.methodName`, which is
 * what the extension looks for (see the `datadogObserve.methodOperation` setting). Measured spans
 * get trace metrics (`trace.app.method.hits`, `.errors`, latency) from 100% of traffic, even when
 * traces are sampled.
 *
 * Setup:
 *   npm i dd-trace
 *   DD_SERVICE=mechflow-api DD_ENV=prod DD_VERSION=$GIT_SHA \
 *     node --import dd-trace/register.js dist/server.js
 *
 * `--import dd-trace/register.js` starts the tracer before your ESM code loads, so Express is
 * instrumented. A Datadog Agent must be reachable (DD_AGENT_HOST, default localhost:8126).
 */
import tracer from "dd-trace";

/** Operation name of method spans; keep in sync with `datadogObserve.methodOperation`. */
export const METHOD_OPERATION = "app.method";

/**
 * Class decorator: trace every method of the class.
 *
 * @example
 *   @Service()
 *   @Traced()
 *   export class TicketService {
 *     async assign(ticketId: string, mechanicId: string) { ... }
 *   }
 */
export function Traced(operation: string = METHOD_OPERATION): ClassDecorator {
  return (target) => {
    const proto = (target as unknown as { prototype: Record<string, unknown> }).prototype;
    for (const key of Object.getOwnPropertyNames(proto)) {
      if (key === "constructor") continue;
      const descriptor = Object.getOwnPropertyDescriptor(proto, key);
      // Skip getters/setters and non-functions.
      if (!descriptor || typeof descriptor.value !== "function") continue;

      const original = descriptor.value as (...args: unknown[]) => unknown;
      // tracer.wrap finishes the span when a returned promise settles and records thrown errors.
      const wrapped = tracer.wrap(
        operation,
        { resource: `${target.name}.${key}`, measured: true },
        original
      );
      // Decorator metadata (routing-controllers, class-validator, TypeDI) is keyed by class and
      // property name, not by the function, so swapping the function keeps it intact.
      Object.defineProperty(proto, key, { ...descriptor, value: wrapped });
    }
  };
}
