import { type MeshPlugin, type MeshPluginOptions } from '@graphql-mesh/types';
import { createDefaultExecutor } from '@graphql-tools/delegate';
import { type ExecutionRequest, type ExecutionResult } from '@graphql-tools/utils';
import { type ResponseCacheConfig, type ResponseCacheEffectingOperationConfig } from './types';
import { evaluate, generateKey } from './utils';

export default function useResponseCache(
    pluginOptions: MeshPluginOptions<ResponseCacheConfig>,
): MeshPlugin<any> {
    const { enabled, caches } = pluginOptions;
    const isEnabled = evaluate(enabled);

    // The subschema is shared between requests. Recover delegation metadata from
    // the execution request, even when another plugin replaces the executor.
    const delegations = new WeakMap<object, WeakMap<object, any[]>>();
    const installed = new WeakMap<object, unknown>();

    return {
        onDelegate(payload) {
            if (!isEnabled) return;

            const schema = payload.schema as any;
            let byInfo = delegations.get(schema);
            if (!byInfo) {
                byInfo = new WeakMap();
                delegations.set(schema, byInfo);
            }
            const info = payload.info as object;
            const candidates = byInfo.get(info) || [];
            const existing = candidates.findIndex(
                candidate =>
                    candidate.sourceName === payload.sourceName &&
                    candidate.typeName === payload.typeName &&
                    candidate.fieldName === payload.fieldName,
            );
            if (existing < 0) candidates.push(payload);
            else candidates[existing] = payload;
            byInfo.set(info, candidates);
            if (installed.get(schema) === schema.executor) return;
            const originalExecutor = schema.executor || createDefaultExecutor(schema.schema);

            const cacheExecutor = async (request: ExecutionRequest) => {
                const candidates = request.info && byInfo.get(request.info);
                if (!candidates || candidates.length !== 1) {
                    const result = await originalExecutor(request);
                    // An info object can be reused for different fields. Bypass the
                    // cache when attribution is ambiguous, but preserve invalidation.
                    for (const candidate of candidates || []) {
                        for (const cache of caches) {
                            const operations = cache.invalidate?.effectingOperations || [];
                            for (const operation of operations) {
                                if (
                                    operation.sourceName !== candidate.sourceName ||
                                    operation.typeName !== candidate.typeName ||
                                    operation.fieldName !== candidate.fieldName ||
                                    !operation.matchPrefix
                                )
                                    continue;
                                const prefix = generateKey(
                                    operation.matchPrefix,
                                    operation,
                                    candidate,
                                    request,
                                );
                                const keys = await candidate.context.cache.getKeysByPrefix(prefix);
                                for (const key of keys) await candidate.context.cache.delete(key);
                            }
                        }
                    }
                    return result;
                }
                const payload = candidates[0];
                const config = caches.find(
                    cache =>
                        cache.sourceName === payload.sourceName &&
                        cache.typeName === payload.typeName &&
                        cache.fieldName === payload.fieldName,
                );
                const searchEffectingOperations = (
                    operation: ResponseCacheEffectingOperationConfig,
                ) =>
                    operation.sourceName === payload.sourceName &&
                    operation.typeName === payload.typeName &&
                    operation.fieldName === payload.fieldName;
                const configByEffectings = caches.filter(cache =>
                    cache?.invalidate?.effectingOperations?.find(searchEffectingOperations),
                );
                const invalidate = async () => {
                    for (const configByEffecting of configByEffectings) {
                        if (!configByEffecting?.invalidate?.effectingOperations) {
                            return;
                        }

                        const effectingConfig =
                            configByEffecting.invalidate.effectingOperations.find(
                                searchEffectingOperations,
                            );
                        if (!effectingConfig?.matchPrefix) {
                            return;
                        }

                        const matchKey = generateKey(
                            effectingConfig.matchPrefix,
                            effectingConfig,
                            payload,
                            request,
                        );

                        const matchKeys = await payload.context.cache.getKeysByPrefix(matchKey);
                        for (const matchKey of matchKeys) {
                            await payload.context.cache.delete(matchKey);
                        }
                    }
                };

                if (!config || payload.context?.request?.headers['cache-control'] === 'no-cache') {
                    const result = (await originalExecutor(request)) as ExecutionResult;

                    await invalidate();

                    return result;
                }

                const cacheKey = generateKey(
                    config.cacheKey ||
                        '{sourceName}-{typeName}-{fieldName}-{argsHash}-{fieldNamesHash}',
                    config,
                    payload,
                    request,
                );

                let result = await payload.context.cache.get(cacheKey);
                if (result) {
                    await invalidate();

                    return result;
                }

                result = (await originalExecutor(request)) as ExecutionResult;

                if (
                    (result?.errors && result.errors.length > 0) ||
                    !result?.data ||
                    (Object.keys(result.data).includes(config.fieldName) &&
                        !result.data[config.fieldName]) ||
                    (Object.keys(result.data).includes('__gqtlw__') &&
                        Object.keys(result.data.__gqtlw__).includes(config.fieldName) &&
                        !result.data.__gqtlw__[config.fieldName])
                ) {
                    return result;
                }

                await payload.context.cache.set(cacheKey, result, config.invalidate);

                await invalidate();

                return result;
            };
            schema.executor = cacheExecutor;
            installed.set(schema, cacheExecutor);
        },
    };
}
