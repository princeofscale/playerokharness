import { Context } from 'cordis';
import type { BotConfig } from '../schemas/settings.js';
import type { StorageService } from './storage.js';

export class PluginPermissionError extends Error {
  constructor(pluginId: string, resource: string) {
    super(
      `Плагин «${pluginId}» не является доверенным (plugins.trusted) и не имеет доступа к «${resource}»`,
    );
    this.name = 'PluginPermissionError';
  }
}

const RESTRICTED_SERVICES = new Set([
  'autoWithdrawal',
  'access',
  'lock',
  'webDashboard',
  'audit',
  'plugins',
]);

// Internal Cordis handles / context factories that would hand an untrusted plugin
// an unwrapped Context or direct ReflectService/FiberService escape hatch.
const RESTRICTED_CONTEXT_PROPS = new Set([
  'reflect',
  'fiber',
  'registry',
  'root',
  'parent',
  'extend',
  'isolate',
  'intercept',
  'use',
  'plugin',
]);

// 'idempotency' holds the double-delivery / double-complete guards: letting an
// untrusted plugin rewrite it would defeat the money-safety net.
const RESTRICTED_STORAGE_KEYS = new Set(['owner_link', 'access_requests', 'config', 'idempotency']);

// Direct mutators bypass the per-key checks above, so they are blocked explicitly.
const RESTRICTED_STORAGE_METHODS = new Set([
  'markDealDelivered',
  'markDealCompleted',
  'rebindItem',
  'getStorePath',
]);

/**
 * Capability-based proxy sandbox for untrusted external plugins.
 * Redacts all credentials from `getConfig()` and blocks access to sensitive
 * services, restricted storage keys, and Cordis internal escape hatches.
 */
export class PluginSandbox {
  public redactConfig(cfg: BotConfig): BotConfig {
    const copy = structuredClone(cfg);
    copy.telegram.api.token = '';
    copy.telegram.bot.password = '';
    copy.playerok.api.cookies = '';
    copy.web.token = '';
    return copy;
  }

  public createRestrictedStorage(pluginId: string, storage: StorageService): StorageService {
    return new Proxy(storage, {
      get: (target, prop) => {
        if (prop === 'getConfig') {
          return () => this.redactConfig(target.getConfig());
        }
        if (
          prop === 'setConfig' ||
          prop === 'updateConfig' ||
          prop === 'exportSnapshot' ||
          // registerStore() would let a plugin re-register "config" (or any store) with a
          // permissive schema / an escaping relativePath and then write it via set().
          prop === 'registerStore' ||
          (typeof prop === 'string' && RESTRICTED_STORAGE_METHODS.has(prop))
        ) {
          return () => {
            throw new PluginPermissionError(pluginId, `storage.${String(prop)}`);
          };
        }
        if (prop === 'get' || prop === 'set' || prop === 'update' || prop === 'runExclusive') {
          const methodName = prop;
          return (name: string, ...rest: unknown[]) => {
            if (RESTRICTED_STORAGE_KEYS.has(name)) {
              throw new PluginPermissionError(pluginId, `storage.${methodName}("${name}")`);
            }
            const fn = Reflect.get(target, methodName, target) as (
              key: string,
              ...args: unknown[]
            ) => unknown;
            return fn.call(target, name, ...rest);
          };
        }
        const val = Reflect.get(target, prop, target);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
  }

  public createRestrictedContext(
    pluginId: string,
    baseCtx: Context,
    rootStorage: StorageService,
  ): Context {
    const storageProxy = this.createRestrictedStorage(pluginId, rootStorage);

    return new Proxy(baseCtx, {
      get(target, prop) {
        if (prop === Context.root) {
          throw new PluginPermissionError(pluginId, 'ctx[Context.root]');
        }
        if (typeof prop === 'string') {
          if (RESTRICTED_SERVICES.has(prop) || RESTRICTED_CONTEXT_PROPS.has(prop)) {
            throw new PluginPermissionError(pluginId, `ctx.${prop}`);
          }
          if (prop === 'storage') {
            return storageProxy;
          }
          if (prop === 'get') {
            // ctx.get('storage') / ctx.get('access') used to return the real service,
            // bypassing both the storage proxy and the restricted-service check.
            return (name: string, strict?: boolean) => {
              if (name === 'storage') return storageProxy;
              if (RESTRICTED_SERVICES.has(name) || RESTRICTED_CONTEXT_PROPS.has(name)) {
                throw new PluginPermissionError(pluginId, `ctx.get("${name}")`);
              }
              return (target as unknown as { get(name: string, strict?: boolean): unknown }).get(
                name,
                strict,
              );
            };
          }
        }
        // Pass `target` as receiver so Cordis's own ReflectService proxy can resolve
        // mixins (`on`, `effect`, `logger`, `parallel`, `emit`) without tripping our
        // `reflect`/`fiber` guards, while direct plugin reads of those props stay blocked.
        const val = Reflect.get(target, prop, target);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
  }
}
